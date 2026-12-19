// Booking self-service (docs/requirements/booking-self-service.md BS-3..BS-8).
import {
  CONFIRMATION_SEND_ACTION, confirmationCommandSchema, Conflict, NotFound,
  SELF_CANCEL_ACTION, SELF_CANCEL_REASON, SELF_RESCHEDULE_ACTION, SELF_RESCHEDULE_REASON,
  selfCancelCommandSchema, selfRescheduleCommandSchema, ValidationFailed,
  type ConfirmationKind, type ManageView, type MessageSendRequested,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, one } from "../crm/rows.js";
import { toJson } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import { firstName } from "../templates/send.js";
import { cancelBookingRow, noticeMessage, queueNotice } from "./cancel.js";
import { bookingTarget, checkBookingSlot, insertBooking } from "./create.js";
import { manageExpiry, signManageToken } from "./manage-token.js";

export { CONFIRMATION_SEND_ACTION, SELF_CANCEL_ACTION, SELF_RESCHEDULE_ACTION };
export interface ManageLinkConfig { readonly secret: string; readonly publicBaseUrl: string }
const manageConfig = (config: unknown): ManageLinkConfig => {
  const m = (config as { manage?: Partial<ManageLinkConfig> } | null)?.manage;
  if (!m || typeof m.secret !== "string" || typeof m.publicBaseUrl !== "string" || !linkOrigin(m.publicBaseUrl))
    throw new ValidationFailed("The booking link is not configured");
  return { secret: m.secret, publicBaseUrl: m.publicBaseUrl };
};
/** BS-3: bearer links require https, or http on loopback only. */
export function linkOrigin(publicBaseUrl: string): boolean {
  let url: URL;
  try { url = new URL(publicBaseUrl); } catch { return false; }
  return url.protocol === "https:"
    || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}
export const manageUrl = (config: ManageLinkConfig, tenantId: string, bookingId: string, startsAt: Date | string) =>
  `${config.publicBaseUrl.replace(/\/+$/, "")}/manage/${signManageToken(
    config.secret, { tenantId, bookingId, expiresAt: manageExpiry(startsAt) })}`;
/** BS-3: use visitor-supplied name only if it is a single plain word of letters; otherwise "there". */
export const greetingName = (displayName: string | null): string =>
  /^[\p{L}\p{M}][\p{L}\p{M}'’.-]*$/u.test(firstName(displayName)) ? firstName(displayName) : "there";

export const selfCancelHandler = actionHandler(bookingTarget(SELF_CANCEL_ACTION, "website"), selfCancelCommandSchema,
  async ({ tx, binding, clock, payload }) => {
    const { record, changed } = await cancelBookingRow(
      tx, binding.tenantId, payload.bookingId, { actorId: null, reason: SELF_CANCEL_REASON, notStarted: true }, clock);
    return { result: toJson({ booking: record, changed }) };
  });

export const selfRescheduleHandler = actionHandler(bookingTarget(SELF_RESCHEDULE_ACTION, "website"), selfRescheduleCommandSchema,
  async ({ tx, binding, clock, payload }) => {
    const t = binding.tenantId;
    const old = await one<{ resource_id: string; starts_at: Date; status: string; intake_item_id: string }>(tx,
      "SELECT resource_id, starts_at, status, intake_item_id FROM bookings WHERE tenant_id=$1 AND id=$2", [t, payload.bookingId]);
    if (!old) throw new NotFound();
    if (old.status !== "confirmed") throw new Conflict("The booking can no longer be changed", { reason: "not_changeable" });
    if (old.starts_at.getTime() === Date.parse(payload.startsAt))
      throw new Conflict("That is the time the booking already has", { reason: "same_time" });
    // BS-8: free old slot first under lock; any error below rolls the entire transaction back.
    const cancelled = await cancelBookingRow(
      tx, t, payload.bookingId, { actorId: null, reason: SELF_RESCHEDULE_REASON, notStarted: true }, clock);
    if (!cancelled.changed) throw new Conflict("The booking can no longer be changed", { reason: "not_changeable" });
    const record = await checkBookingSlot(
      tx, t, { bookingId: payload.newBookingId, resourceId: old.resource_id, startsAt: payload.startsAt }, clock());
    const booking = await insertBooking(
      tx, record, { source: "website", intakeItemId: old.intake_item_id, rescheduledFrom: payload.bookingId });
    return { result: toJson({ previousBookingId: payload.bookingId, booking }) };
  });

export const confirmationMessage = (input: Parameters<typeof noticeMessage>[0] & {
  readonly url: string; readonly kind: ConfirmationKind;
}): MessageSendRequested => noticeMessage(input, (b, when) => {
  const moved = input.kind === "rescheduled";
  const line = moved ? `is now on ${when}` : `is booked for ${when}`;
  return {
    subject: moved ? `Your appointment is moved to ${when}` : `Your appointment on ${when} is confirmed`,
    body: `Hi ${greetingName(input.displayName)},\n\nYour appointment with ${b} ${line} (${input.timeZone}).\n\n`
      + `Need to change it? Use this private link to cancel it or pick another time:\n${input.url}\n\n`
      + `Please keep the link to yourself. It stops working when the appointment starts.\n\n${b}`,
  };
});
export const confirmationMessageId = (tenantId: string, bookingId: string) =>
  derivedId(tenantId, bookingId, "booking-confirmation");

export const confirmationSendHandler = actionHandler(bookingTarget(CONFIRMATION_SEND_ACTION, "website"), confirmationCommandSchema,
  async ({ tx, binding, now, config, payload }) => {
    const link = manageConfig(config), t = binding.tenantId;
    const f = await one<{
      status: string; starts_at: Date; time_zone: string; business: string; submitted_name: string;
      submitted_email: string; intake_status: string; intake_contact_id: string | null; matched: string[];
    }>(tx,
      `SELECT b.status, b.starts_at, r.time_zone, t.name AS business, i.submitted_name, i.submitted_email,
              i.status AS intake_status, i.contact_id AS intake_contact_id, i.matched_contact_ids AS matched
         FROM bookings b JOIN tenants t ON t.tenant_id = b.tenant_id
         JOIN booking_resources r ON r.tenant_id = b.tenant_id AND r.id = b.resource_id
         JOIN intake_items i ON i.tenant_id = b.tenant_id AND i.id = b.intake_item_id
        WHERE b.tenant_id=$1 AND b.id=$2`, [t, payload.bookingId]);
    if (!f) throw new NotFound();
    if (f.status !== "confirmed" || f.starts_at.getTime() <= now.getTime()) return { result: toJson({ notice: "not_confirmed" }) };
    // BS-3: never send to an unreviewed address on possible_match.
    const found = (f.intake_status === "new_contact" || f.intake_status === "linked") && f.intake_contact_id
      ? await one<{ id: string; email: string | null }>(tx,
        "SELECT id, normalized_email AS email FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, f.intake_contact_id])
      : f.intake_status === "possible_match" ? await one<{ id: string; email: string | null }>(tx,
        `SELECT id, normalized_email AS email FROM crm_contacts
          WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND normalized_email = $3 ORDER BY id LIMIT 1`,
        [t, f.matched, f.submitted_email]) : undefined;
    const { notice, event } = queueNotice(found, (contactId) => confirmationMessage({
      messageId: confirmationMessageId(t, payload.bookingId), contactId, displayName: f.submitted_name,
      business: f.business, startsAt: f.starts_at, timeZone: f.time_zone,
      url: manageUrl(link, t, payload.bookingId, f.starts_at), kind: payload.kind,
    }));
    return { result: toJson({ notice }), ...(event ? { event } : {}) };
  });

export const bookingSelfServiceHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [SELF_CANCEL_ACTION]: selfCancelHandler,
  [SELF_RESCHEDULE_ACTION]: selfRescheduleHandler,
  [CONFIRMATION_SEND_ACTION]: confirmationSendHandler,
});

/** BS-4: newest booking in the bounded move chain starting at bookingId. */
async function liveSuccessor(tx: Transaction, t: string, bookingId: string) {
  type Next = { id: string; status: string; starts_at: Date; ends_at: Date };
  let found: Next | undefined;
  for (let hop = 0, from = bookingId; hop < 16; hop += 1) {
    const next = await one<Next>(tx,
      `SELECT id, status, starts_at, ends_at FROM bookings
        WHERE tenant_id=$1 AND rescheduled_from=$2 ORDER BY created_at DESC, id LIMIT 1`, [t, from]);
    if (!next) break;
    found = next;
    if (next.status !== "cancelled") break;
    from = next.id;
  }
  return found;
}

/** BS-4: public manage-link view under tenant RLS; missing or non-website bookings throw NotFound. */
export async function manageView(
  tx: Transaction, tenantId: string, bookingId: string, now: Date, link: ManageLinkConfig | null,
): Promise<{ view: ManageView; resourceId: string }> {
  const row = await one<{
    id: string; status: string; starts_at: Date; ends_at: Date; resource_id: string; resource_name: string | null;
    time_zone: string; slot_length_minutes: number; business: string; source: string;
  }>(tx,
    `SELECT b.id, b.status, b.starts_at, b.ends_at, b.resource_id, r.name AS resource_name, r.time_zone,
            r.slot_length_minutes, t.name AS business, b.source
       FROM bookings b JOIN booking_resources r ON r.tenant_id = b.tenant_id AND r.id = b.resource_id
       JOIN tenants t ON t.tenant_id = b.tenant_id WHERE b.tenant_id=$1 AND b.id=$2`, [tenantId, bookingId]);
  if (!row || row.source !== "website") throw new NotFound();
  let state: ManageView["state"] = "confirmed", movedTo: ManageView["movedTo"] = null;
  if (row.status === "cancelled") {
    state = "cancelled";
    const next = link ? await liveSuccessor(tx, tenantId, bookingId) : undefined;
    if (next && link) {
      state = "moved";
      movedTo = {
        startsAt: next.starts_at.toISOString(), endsAt: next.ends_at.toISOString(),
        token: signManageToken(link.secret, { tenantId, bookingId: next.id, expiresAt: manageExpiry(next.starts_at) }),
      };
    }
  } else if (row.starts_at.getTime() <= now.getTime()) state = "started";
  return {
    resourceId: row.resource_id,
    view: {
      state, businessName: row.business, serviceName: row.resource_name,
      startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(),
      timeZone: row.time_zone, slotLengthMinutes: row.slot_length_minutes, canChange: state === "confirmed", movedTo,
    },
  };
}
