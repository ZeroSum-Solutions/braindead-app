import {
  Conflict, intakeItemOutputSchema, linkIntakeItemCommandSchema, publicBookingRequestCommandSchema,
  publicBookingRequestOutputSchema, rejectIntakeItemCommandSchema, TenantDenied,
  type ActionBinding, type IntakeItemOutput, type JsonValue, type LinkIntakeItemCommand,
  type PublicBookingRequestCommand, type RejectIntakeItemCommand,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { actionHandler, all, clockInstant, dispatchWith, one, ownedTarget, rowOwned } from "../crm/rows.js";
import { loadIntakeItem } from "../reads/intake.js";
import { PUBLIC_REQUEST_ACTION, publicRequestHandler } from "./public-request.js";

const resolveItem = ownedTarget("intake_items", "intake_item", "Intake actions require an intake_item target");
type JsonObject = { [key: string]: JsonValue };
const isObject = (v: JsonValue | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

/** Backfill disclosureText on pre-P-8 stored results so identical retries still replay. */
async function addDisclosureText(tx: Transaction, result: JsonValue, binding: ActionBinding): Promise<JsonValue> {
  if (!isObject(result) || !isObject(result.consent)) return result;
  const missing = Object.entries(result.consent)
    .filter((entry): entry is [string, JsonObject] => isObject(entry[1]) && !("disclosureText" in entry[1]));
  if (missing.length === 0) return result;
  const texts = new Map((await all<{ channel: string; disclosure_text: string }>(tx,
    `SELECT channel::text AS channel, disclosure_text FROM intake_item_consent
      WHERE tenant_id=$1 AND intake_item_id=$2`, [binding.tenantId, binding.target.id]))
    .map((r) => [r.channel, r.disclosure_text]));
  const consent = { ...result.consent };
  for (const [channel, row] of missing) {
    let text = texts.get(channel);
    if (text === undefined && typeof result.pageId === "string" && typeof row.disclosureVersion === "string") {
      text = (await one<{ text: string }>(tx,
        "SELECT text FROM booking_page_disclosures WHERE tenant_id=$1 AND page_id=$2 AND version=$3",
        [binding.tenantId, result.pageId, row.disclosureVersion]))?.text;
    }
    if (text !== undefined) consent[channel] = { ...row, disclosureText: text };
  }
  return { ...result, consent };
}

const reviewHandler = <P extends { intakeItemId: string }>(
  schema: Parameters<typeof actionHandler<P>>[1],
  apply: (tx: Transaction, t: string, actorId: string, at: string, payload: P) => Promise<void>,
) => actionHandler(resolveItem, schema, async ({ tx, binding, now, payload }) => {
  const t = binding.tenantId;
  const row = await one<{ status: string }>(tx,
    "SELECT status FROM intake_items WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, payload.intakeItemId]);
  if (!row) throw new TenantDenied();
  if (row.status !== "possible_match")
    throw new Conflict("The intake item was already reviewed", { reason: "already_reviewed" });
  await apply(tx, t, binding.actorId, clockInstant(now), payload);
  const item = await loadIntakeItem(tx, t, payload.intakeItemId);
  if (!item) throw new TenantDenied();
  return { result: { ...item } };
}, { upgradeStoredResult: addDisclosureText });

const linkIntakeItemHandler = reviewHandler(linkIntakeItemCommandSchema, async (tx, t, actorId, at, payload) => {
  if (!(await rowOwned(tx, "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, payload.contactId])))
    throw new TenantDenied("Contact is not owned by this tenant");
  // P-8: fill only channels lacking recorded evidence; existing grants/denials stay.
  const filled = await tx.query(
    `INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
     SELECT c.tenant_id, $3, c.channel, c.status, 'intake:' || c.intake_item_id::text, c.recorded_at
       FROM intake_item_consent c WHERE c.tenant_id=$1 AND c.intake_item_id=$2
     ON CONFLICT (tenant_id,contact_id,channel) DO NOTHING`, [t, payload.intakeItemId, payload.contactId]);
  if ((filled.rowCount ?? 0) > 0)
    await tx.query("UPDATE crm_contacts SET updated_at=$3 WHERE tenant_id=$1 AND id=$2", [t, payload.contactId, at]);
  await tx.query("UPDATE intake_items SET status='linked', contact_id=$3, reviewed_at=$4, reviewed_by=$5 WHERE tenant_id=$1 AND id=$2",
    [t, payload.intakeItemId, payload.contactId, at, actorId]);
});
const rejectIntakeItemHandler = reviewHandler(rejectIntakeItemCommandSchema, async (tx, t, actorId, at, payload) => {
  await tx.query("UPDATE intake_items SET status='rejected', reviewed_at=$3, reviewed_by=$4 WHERE tenant_id=$1 AND id=$2",
    [t, payload.intakeItemId, at, actorId]);
});

/** M3a intake actions; disjoint from bookingHandlers (B-27) and crmHandlers (C-23). */
export const intakeHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [PUBLIC_REQUEST_ACTION]: publicRequestHandler,
  "intake.item.link": linkIntakeItemHandler,
  "intake.item.reject": rejectIntakeItemHandler,
});
export { signBookingKey, verifyBookingKey, type BookingKeySecrets, type BookingPageRef } from "./keys.js";
export const linkIntakeItem =
  dispatchWith<LinkIntakeItemCommand, IntakeItemOutput>(linkIntakeItemCommandSchema, intakeItemOutputSchema);
export const rejectIntakeItem =
  dispatchWith<RejectIntakeItemCommand, IntakeItemOutput>(rejectIntakeItemCommandSchema, intakeItemOutputSchema);
export const requestPublicBooking =
  dispatchWith<PublicBookingRequestCommand, ReturnType<typeof publicBookingRequestOutputSchema.parse>>(
    publicBookingRequestCommandSchema, publicBookingRequestOutputSchema);
