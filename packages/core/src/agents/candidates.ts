// M6 candidates and per-inquiry checks (agents.md G-7..G-9).
import { companyFactsForPrompt, type FollowUpPrompt, type FollowUpSettings, type FollowUpSkipReason } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readCompanyFacts } from "../business/facts.js";
import { consentBlock, usableEmail } from "../delivery/policy.js";
import { contactDrafts } from "./controls.js";
import { DAY_MS, HOUR_MS, qOne, qRows } from "./shared.js";

export interface Candidate { readonly intakeItemId: string; readonly contactId: string; readonly createdAt: Date }

export async function findCandidates(
  tx: Transaction, tid: string, s: FollowUpSettings, now: Date, limit: number, runId: string,
): Promise<Candidate[]> {
  if (limit < 1) return [];
  return (await qRows<{ id: string; contact_id: string; created_at: Date }>(tx,
    `SELECT i.id, i.contact_id, i.created_at FROM intake_items i
      WHERE i.tenant_id=$1 AND i.contact_id IS NOT NULL AND i.status IN ('new_contact','linked')
        AND i.created_at <= $2 AND i.created_at > $3
        AND NOT EXISTS (SELECT 1 FROM intake_items l WHERE l.tenant_id=i.tenant_id AND l.contact_id=i.contact_id
          AND (l.created_at, l.id) > (i.created_at, i.id))
        AND NOT EXISTS (SELECT 1 FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id
          AND (f.outcome='drafted' OR f.run_id=$5))
        AND NOT EXISTS (SELECT 1 FROM inbox_replies r WHERE r.tenant_id=i.tenant_id AND r.contact_id=i.contact_id
          AND r.status<>'discarded' AND r.created_at >= i.created_at)
      ORDER BY (SELECT max(f.created_at) FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id)
        ASC NULLS FIRST, i.created_at, i.id LIMIT $4`,
    [tid, new Date(now.getTime() - s.waitHours * HOUR_MS), new Date(now.getTime() - s.lookbackDays * DAY_MS), limit, runId],
  )).map((r) => ({ intakeItemId: r.id, contactId: r.contact_id, createdAt: r.created_at }));
}
export const loadInquiry = async (tx: Transaction, tid: string, id: string, cid: string): Promise<Candidate | null> => {
  const r = await qOne<{ created_at: Date }>(tx,
    "SELECT created_at FROM intake_items WHERE tenant_id=$1 AND id=$2 AND contact_id=$3 AND status IN ('new_contact','linked')",
    [tid, id, cid]);
  return r ? { intakeItemId: id, contactId: cid, createdAt: r.created_at } : null;
};
export async function checkCandidate(
  tx: Transaction, tid: string, c: Candidate, s: FollowUpSettings, now: Date,
): Promise<FollowUpSkipReason | null> {
  if (await qOne(tx, "SELECT 1 FROM intake_items WHERE tenant_id=$1 AND contact_id=$2 AND (created_at, id) > ($3, $4) LIMIT 1",
    [tid, c.contactId, c.createdAt, c.intakeItemId])) return "superseded";
  const ct = await qOne<{ email: string | null; suppressed: boolean; consent: "granted" | "denied" | null }>(tx,
    `SELECT c.normalized_email AS email,
       EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='email' AND s.address=c.normalized_email) AS suppressed,
       (SELECT k.status::text FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id AND k.contact_id=c.id AND k.channel='email') AS consent
       FROM crm_contacts c WHERE c.tenant_id=$1 AND c.id=$2`, [tid, c.contactId]);
  if (!ct || usableEmail(ct.email) === null) return "no_email";
  const b = consentBlock({ channel: "email", purpose: "transactional", consent: ct.consent, suppressed: ct.suppressed });
  if (b === "suppressed" || b === "consent_denied") return b;
  if (await qOne(tx, "SELECT 1 FROM inbox_replies WHERE tenant_id=$1 AND contact_id=$2 AND status<>'discarded' AND created_at >= $3 LIMIT 1",
    [tid, c.contactId, c.createdAt])) return "answered";
  return (await contactDrafts(tx, tid, c.contactId, s, now)) >= s.maxDraftsPerContact ? "contact_cap" : null;
}
export async function buildPrompt(tx: Transaction, tid: string, c: Candidate): Promise<FollowUpPrompt> {
  const company = companyFactsForPrompt(await readCompanyFacts(tx, tid));
  const r = (await qOne<{ customer: string; notes: string | null; starts_at: Date | null; ends_at: Date | null; time_zone: string | null }>(tx,
    `SELECT coalesce(c.display_name, i.submitted_name) AS customer, i.notes, b.starts_at, b.ends_at, r.time_zone
       FROM intake_items i JOIN crm_contacts c ON c.tenant_id=i.tenant_id AND c.id=i.contact_id
       LEFT JOIN bookings b ON b.tenant_id=i.tenant_id AND b.intake_item_id=i.id AND b.status='confirmed'
       LEFT JOIN booking_resources r ON r.tenant_id=b.tenant_id AND r.id=b.resource_id WHERE i.tenant_id=$1 AND i.id=$2`,
    [tid, c.intakeItemId]))!;
  return { company, customerName: r.customer, requestedAt: c.createdAt.toISOString(), notes: r.notes,
    booking: r.starts_at && r.ends_at ? { startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(),
      timeZone: r.time_zone ?? "UTC" } : null };
}
