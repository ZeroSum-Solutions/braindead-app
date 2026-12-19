// booking.public_request (public-intake.md P-1, P-4..P-9). Atomic inside dispatcher tx.
import {
  Conflict, intakeConsentPurpose, NotFound, publicBookingRequestCommandSchema,
  type PublicBookingRequestInput, type PublicBookingRequestResult,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { bookingTarget, checkBookingSlot, insertBooking } from "../booking/create.js";
import { lockIdentities } from "../crm/contact.js";
import { actionHandler, all, clockInstant, idInUse, withRetrySavepoint } from "../crm/rows.js";
import { loadPublishedPage, pageHasResource } from "../reads/intake.js";

export const PUBLIC_REQUEST_ACTION = "booking.public_request";
const CHANNELS = ["email", "sms"] as const;
interface Claim { outcome: "new_contact" | "possible_match"; contactId: string | null; matched: string[] }

/** P-7: create contact if no email/phone matches; else leave contacts untouched and report matches. */
async function claimContact(tx: Transaction, t: string, input: PublicBookingRequestInput, now: string): Promise<Claim> {
  const rows = await all<{ id: string; normalized_email: string | null; e164_phone: string | null }>(tx,
    `SELECT id, normalized_email, e164_phone FROM crm_contacts
      WHERE tenant_id=$1 AND (id=$2 OR normalized_email=$3 OR e164_phone=$4) ORDER BY id`,
    [t, input.contactId, input.email, input.phone]);
  const matched = rows
    .filter((r) => r.normalized_email === input.email || (input.phone !== null && r.e164_phone === input.phone))
    .map((r) => r.id);
  if (matched.length > 0) return { outcome: "possible_match", contactId: null, matched };
  if (rows.some((r) => r.id === input.contactId)) throw idInUse("contact");
  await tx.query(
    `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6)`, [t, input.contactId, input.name, input.email, input.phone, now]);
  return { outcome: "new_contact", contactId: input.contactId, matched: [] };
}

export const publicRequestHandler = actionHandler(bookingTarget(PUBLIC_REQUEST_ACTION, "unused"),
  publicBookingRequestCommandSchema, async ({ tx, binding, now, payload: input }) => {
    const at = clockInstant(now), t = binding.tenantId;
    // P-4: recheck page and resource inside the write; both failures look identical.
    const page = await loadPublishedPage(tx, t, input.pageId);
    if (!page || !(await pageHasResource(tx, t, input.pageId, input.resourceId))) throw new NotFound();
    // P-8: consent counts only against the disclosure the visitor was shown.
    if (page.disclosure_version !== input.disclosureVersion)
      throw new Conflict("The consent disclosure changed", { reason: "disclosure_changed" });
    // P-6: resource lock before identity locks (prevents deadlock; hides match timing).
    const slot = await checkBookingSlot(tx, t,
      { bookingId: input.bookingId, resourceId: input.resourceId, startsAt: input.startsAt }, now);
    await lockIdentities(tx, t, input);
    const claim = await withRetrySavepoint(tx, "intake_contact_claim", () => claimContact(tx, t, input, at));
    await tx.query(
      `INSERT INTO intake_items (tenant_id,id,kind,status,channel,page_id,submitted_name,submitted_email,
         submitted_phone,notes,matched_contact_ids,contact_id,created_at)
       VALUES ($1,$2,'booking_request',$3,$4,$5,$6,$7,$8,$9,$10::uuid[],$11,$12)`,
      [t, input.intakeItemId, claim.outcome, input.channel, input.pageId, input.name, input.email,
        input.phone, input.notes, claim.matched, claim.contactId, at]);
    for (const ch of CHANNELS) {
      if (!input.consent[ch]) continue;
      await tx.query(
        `INSERT INTO intake_item_consent (tenant_id,intake_item_id,channel,status,purpose,disclosure_version,
           disclosure_text,source,recorded_at)
         VALUES ($1,$2,$3::crm_consent_channel,'granted',$4,$5,$6,$7,$8)`,
        [t, input.intakeItemId, ch, intakeConsentPurpose, page.disclosure_version, page.disclosure_text,
          `${input.channel}:${input.pageId}`, at]);
      if (claim.outcome === "new_contact") {
        await tx.query(
          `INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
           VALUES ($1,$2,$3::crm_consent_channel,'granted',$4,$5)`,
          [t, claim.contactId, ch, `intake:${input.intakeItemId}`, at]);
      }
    }
    const booking = await insertBooking(tx, slot, { source: "website", intakeItemId: input.intakeItemId });
    const result: PublicBookingRequestResult = {
      bookingId: booking.id, intakeItemId: input.intakeItemId, resourceId: booking.resourceId,
      startsAt: booking.startsAt, endsAt: booking.endsAt, outcome: claim.outcome, contactId: claim.contactId,
    };
    return { result: { ...result } };
  });
