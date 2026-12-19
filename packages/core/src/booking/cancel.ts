// booking.cancel (B-29..B-35) and booking.outcome.set (B-37..B-46).
import {
  cancelBookingCommandSchema, CANCEL_BOOKING_ACTION, Conflict, MESSAGE_SEND_REQUESTED,
  SET_BOOKING_OUTCOME_ACTION, setBookingOutcomeCommandSchema,
  type BookingOutcome, type BookingRecord, type CancelBookingResult, type CancelNotice,
  type JsonValue, type MessageSendRequested, type SetBookingOutcomeResult,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, clockInstant, one } from "../crm/rows.js";
import { usableEmail } from "../delivery/policy.js";
import { toJson } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import { baseBookingCols, bookingRecord, type BookingRow } from "../reads/booking.js";
import { firstName, localStart } from "../templates/send.js";
import { bookingTarget, lockedBooking, lockResource } from "./create.js";

export { CANCEL_BOOKING_ACTION, SET_BOOKING_OUTCOME_ACTION, lockResource };

interface CancelRow extends BookingRow { cancelled_at: Date | null; cancel_reason: string | null }
interface OutcomeRow extends BookingRow { outcome: BookingOutcome | null; outcome_set_at: Date | null }
const CANCEL_COLUMNS = `${baseBookingCols}, cancelled_at, cancel_reason`;
const OUTCOME_COLUMNS = `${baseBookingCols}, outcome, outcome_set_at`;

export interface CancelledBooking {
  readonly record: BookingRecord; readonly cancelledAt: string; readonly reason: string | null; readonly changed: boolean;
}

async function updateConfirmed<Row extends object>(
  tx: Transaction, t: string, id: string, setSql: string, cols: string, params: unknown[], verb: string,
): Promise<Row> {
  const updated = await one<Row>(tx,
    `UPDATE bookings SET ${setSql} WHERE tenant_id=$1 AND id=$2 AND status='confirmed' RETURNING ${cols}`,
    [t, id, ...params]);
  if (!updated) throw new Conflict(`The booking changed while it was being ${verb}`, { reason: "stale_booking" });
  return updated;
}

/** B-30/B-31/B-41/BS-6: cancel under resource lock; reads clock after lock wait; clears outcome. */
export async function cancelBookingRow(
  tx: Transaction, t: string, id: string,
  by: { readonly actorId: string | null; readonly reason: string | null; readonly notStarted?: boolean }, clock: () => Date,
): Promise<CancelledBooking> {
  const row = await lockedBooking<CancelRow>(tx, t, id, CANCEL_COLUMNS);
  const now = clock(), at = clockInstant(now);
  if (row.status === "cancelled")
    return { record: bookingRecord(row), cancelledAt: row.cancelled_at!.toISOString(), reason: row.cancel_reason, changed: false };
  if (by.notStarted && row.starts_at.getTime() <= now.getTime())
    throw new Conflict("The appointment has already started", { reason: "too_late" });
  if (row.ends_at.getTime() <= now.getTime()) throw new Conflict("The booking is already over", { reason: "booking_over" });
  const updated = await updateConfirmed<CancelRow>(tx, t, id,
    "status='cancelled', cancelled_at=$3::timestamptz, cancelled_by=$4, cancel_reason=$5, " +
      "outcome=NULL, outcome_set_at=NULL, outcome_set_by=NULL",
    CANCEL_COLUMNS, [at, by.actorId, by.reason], "cancelled");
  return { record: bookingRecord(updated), cancelledAt: at, reason: by.reason, changed: true };
}

/** B-39: mark under resource lock (serializes with cancel); reads clock after lock wait. */
export async function setBookingOutcomeRow(
  tx: Transaction, t: string, id: string,
  by: { readonly actorId: string | null; readonly outcome: BookingOutcome }, clock: () => Date,
): Promise<SetBookingOutcomeResult> {
  const row = await lockedBooking<OutcomeRow>(tx, t, id, OUTCOME_COLUMNS);
  const now = clock();
  if (row.status === "cancelled") throw new Conflict("A cancelled booking has no outcome", { reason: "booking_cancelled" });
  if (row.starts_at.getTime() > now.getTime())
    throw new Conflict("The appointment has not started yet", { reason: "booking_not_started" });
  if (row.outcome === by.outcome && row.outcome_set_at)
    return { booking: bookingRecord(row), outcome: by.outcome, outcomeAt: row.outcome_set_at.toISOString(), changed: false };
  const at = clockInstant(now);
  const updated = await updateConfirmed<OutcomeRow>(tx, t, id,
    "outcome=$3, outcome_set_at=$4::timestamptz, outcome_set_by=$5", OUTCOME_COLUMNS, [by.outcome, at, by.actorId], "marked");
  return { booking: bookingRecord(updated), outcome: by.outcome, outcomeAt: at, changed: true };
}

/** B-33: customer linked by owner or from the creating website request. */
export const bookingCustomer = (tx: Transaction, t: string, id: string) => one<{
  contact_id: string | null; display_name: string | null; email: string | null;
  business: string; time_zone: string; starts_at: Date;
}>(tx,
  `SELECT c.id AS contact_id, c.display_name, c.normalized_email AS email, t.name AS business, r.time_zone, b.starts_at
     FROM bookings b JOIN tenants t ON t.tenant_id = b.tenant_id
     JOIN booking_resources r ON r.tenant_id = b.tenant_id AND r.id = b.resource_id
     LEFT JOIN booking_contacts l ON l.tenant_id = b.tenant_id AND l.booking_id = b.id
     LEFT JOIN intake_items i ON i.tenant_id = b.tenant_id AND i.id = b.intake_item_id AND i.status IN ('new_contact','linked')
     LEFT JOIN crm_contacts c ON c.tenant_id = b.tenant_id AND c.id = coalesce(l.contact_id, i.contact_id)
    WHERE b.tenant_id=$1 AND b.id=$2`, [t, id]);

export const oneLine = (text: string, max: number): string => [...text.replace(/\s+/g, " ").trim()].slice(0, max).join("");

/** Shared builder for transactional booking email notices (D-6: destination is null). */
export function noticeMessage(
  input: {
    readonly messageId: string; readonly contactId: string; readonly displayName: string | null;
    readonly business: string; readonly startsAt: Date; readonly timeZone: string;
  },
  render: (business: string, when: string) => { subject: string; body: string },
): MessageSendRequested {
  const { subject, body } = render(oneLine(input.business, 120) || "our business", localStart(input.startsAt, input.timeZone));
  return {
    messageId: input.messageId, contactId: input.contactId, channel: "email",
    purpose: "transactional", destination: null, subject, body,
  };
}
export function queueNotice(
  found: { id: string; email: string | null } | undefined,
  build: (contactId: string) => MessageSendRequested,
): { notice: "no_customer" | "no_email" | "queued"; event?: { type: string; payload: JsonValue } } {
  if (!found) return { notice: "no_customer" };
  if (usableEmail(found.email) === null) return { notice: "no_email" };
  return { notice: "queued", event: { type: MESSAGE_SEND_REQUESTED, payload: { ...build(found.id) } } };
}

/** B-33: plain cancellation email; never carries the owner's reason (B-29). */
export const cancellationNotice = (input: Parameters<typeof noticeMessage>[0]): MessageSendRequested =>
  noticeMessage(input, (b, when) => ({
    subject: `Your appointment on ${when} is cancelled`,
    body: `Hi ${firstName(input.displayName)},\n\n${b} has cancelled your appointment on ${when} (${input.timeZone}).\n\n`
      + `If you would still like to be seen, please contact ${b} to book another time.\n\n${b}`,
  }));
export const cancellationMessageId = (tenantId: string, bookingId: string) =>
  derivedId(tenantId, bookingId, "booking-cancel-notice"); // D-2: one notice per booking, ever.

export async function queueCancellationNotice(tx: Transaction, t: string, id: string) {
  const c = await bookingCustomer(tx, t, id);
  return queueNotice(c?.contact_id ? { id: c.contact_id, email: c.email } : undefined, (contactId) => cancellationNotice({
    messageId: cancellationMessageId(t, id), contactId, displayName: c!.display_name,
    business: c!.business, startsAt: c!.starts_at, timeZone: c!.time_zone,
  }));
}

export const cancelBookingHandler = actionHandler(bookingTarget(CANCEL_BOOKING_ACTION, "exists"), cancelBookingCommandSchema,
  async ({ tx, binding, clock, payload }) => {
    const cancelled = await cancelBookingRow(
      tx, binding.tenantId, payload.bookingId, { actorId: binding.actorId, reason: payload.reason }, clock);
    let notice: CancelNotice = "already_cancelled", event: { type: string; payload: JsonValue } | undefined;
    if (cancelled.changed) {
      if (!payload.notifyCustomer) notice = "off";
      else ({ notice, event } = await queueCancellationNotice(tx, binding.tenantId, payload.bookingId));
    }
    const result: CancelBookingResult = {
      booking: cancelled.record, cancelledAt: cancelled.cancelledAt, reason: cancelled.reason, customerNotice: notice,
    };
    return { result: toJson(result), ...(event ? { event } : {}) };
  });
export const setBookingOutcomeHandler = actionHandler(
  bookingTarget(SET_BOOKING_OUTCOME_ACTION, "exists"), setBookingOutcomeCommandSchema,
  async ({ tx, binding, clock, payload }) => ({
    result: toJson(await setBookingOutcomeRow(
      tx, binding.tenantId, payload.bookingId, { actorId: binding.actorId, outcome: payload.outcome }, clock)),
  }));
export const bookingCancelHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CANCEL_BOOKING_ACTION]: cancelBookingHandler,
});
export const bookingOutcomeHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [SET_BOOKING_OUTCOME_ACTION]: setBookingOutcomeHandler,
});
