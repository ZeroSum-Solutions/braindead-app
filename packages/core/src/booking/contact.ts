// Booking customer link (booking-customer.md BC-2..BC-5) for owner-made bookings.
import {
  Conflict, linkBookingContactCommandSchema, NotFound, unlinkBookingContactCommandSchema,
  type BookingContactResult, type JsonValue,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, clockInstant, lockScoped, one } from "../crm/rows.js";
import { toJson } from "../edge/dispatch-util.js";
import { requireMember } from "../members/access.js";
import { bookingTarget } from "./create.js";

export const LINK_BOOKING_CONTACT_ACTION = "booking.contact.link";
export const UNLINK_BOOKING_CONTACT_ACTION = "booking.contact.unlink";

interface LinkState { contactId: string | null; name: string | null; revision: number; hasRow: boolean }
const staleRevision = (currentRevision: number) =>
  new Conflict("The booking's customer changed", { reason: "stale_revision", currentRevision });
const resultOf = (bookingId: string, contactId: string | null, name: string | null, revision: number): JsonValue =>
  toJson({
    bookingId, revision, customer: contactId === null ? null : { contactId, name, status: "linked" },
  } satisfies BookingContactResult);

async function changeLink(
  tx: Transaction, t: string, bookingId: string, expected: number, contactId: string | null, actorId: string, at: string,
): Promise<number> {
  const updated = await one<{ revision: number }>(tx,
    `UPDATE booking_contacts SET contact_id=$3, linked_by=$4, linked_at=$5::timestamptz, revision=revision+1
      WHERE tenant_id=$1 AND booking_id=$2 AND revision=$6 RETURNING revision`, [t, bookingId, contactId, actorId, at, expected]);
  if (updated) return updated.revision;
  const now = await one<{ revision: number }>(tx,
    "SELECT revision FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2", [t, bookingId]);
  throw staleRevision(now?.revision ?? 0);
}

const resolveBooking = bookingTarget("Booking contact actions", "exists");
const contactHandler = <P extends { bookingId: string; expectedRevision: number }>(
  schema: Parameters<typeof actionHandler<P>>[1],
  apply: (ctx: { tx: Transaction; t: string; actorId: string; at: string; payload: P; state: LinkState }) => Promise<JsonValue>,
) => actionHandler(resolveBooking, schema, async ({ tx, binding, now, payload }) => {
  await requireMember(tx, binding.tenantId, binding.actorId, "calendar");
  await requireMember(tx, binding.tenantId, binding.actorId, "customers");
  // Advisory lock serializes first-row inserts too; CAS above guards contact deletion (BC-7).
  await lockScoped(tx, "booking-contact", binding.tenantId, payload.bookingId);
  const row = await one<{ source: string; contact_id: string | null; name: string | null; revision: number | null }>(tx,
    `SELECT b.source, bc.contact_id, c.display_name AS name, bc.revision FROM bookings b
       LEFT JOIN booking_contacts bc ON bc.tenant_id = b.tenant_id AND bc.booking_id = b.id
       LEFT JOIN crm_contacts c ON c.tenant_id = bc.tenant_id AND c.id = bc.contact_id
      WHERE b.tenant_id=$1 AND b.id=$2`, [binding.tenantId, payload.bookingId]);
  if (!row) throw new NotFound();
  // BC-2: website bookings take their customer only from intake review.
  if (row.source !== "owner")
    throw new Conflict("A website booking takes its customer from the intake review", { reason: "intake_booking" });
  const revision = row.revision ?? 0;
  if (revision !== payload.expectedRevision) throw staleRevision(revision);
  const state: LinkState = { contactId: row.contact_id, name: row.name, revision, hasRow: row.revision !== null };
  return { result: await apply({ tx, t: binding.tenantId, actorId: binding.actorId, at: clockInstant(now), payload, state }) };
});

export const linkBookingContactHandler = contactHandler(linkBookingContactCommandSchema,
  async ({ tx, t, actorId, at, payload, state }) => {
    const contact = await one<{ display_name: string | null }>(tx,
      "SELECT display_name FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR KEY SHARE", [t, payload.contactId]);
    if (!contact) throw new NotFound();
    if (state.contactId === payload.contactId) return resultOf(payload.bookingId, state.contactId, state.name, state.revision);
    const rev = state.hasRow
      ? await changeLink(tx, t, payload.bookingId, state.revision, payload.contactId, actorId, at)
      : (await tx.query(
        `INSERT INTO booking_contacts (tenant_id, booking_id, contact_id, linked_by, linked_at, revision)
         VALUES ($1,$2,$3,$4,$5::timestamptz,1)`, [t, payload.bookingId, payload.contactId, actorId, at]), 1);
    return resultOf(payload.bookingId, payload.contactId, contact.display_name, rev);
  });

export const unlinkBookingContactHandler = contactHandler(unlinkBookingContactCommandSchema,
  async ({ tx, t, actorId, at, payload, state }) => {
    // BC-4: keep the row so revision only grows; clearing an empty link is a no-op.
    const rev = state.contactId === null
      ? state.revision : await changeLink(tx, t, payload.bookingId, state.revision, null, actorId, at);
    return resultOf(payload.bookingId, null, null, rev);
  });

export const bookingContactHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [LINK_BOOKING_CONTACT_ACTION]: linkBookingContactHandler,
  [UNLINK_BOOKING_CONTACT_ACTION]: unlinkBookingContactHandler,
});
