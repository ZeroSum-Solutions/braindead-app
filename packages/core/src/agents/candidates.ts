import { companyFactsForPrompt, type FollowUpPrompt } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readCompanyFacts } from "../business/facts.js";
import { qOne } from "./shared.js";

/** BP-21: prompt builder reads company facts exclusively via `readCompanyFacts`. */
export async function buildPrompt(
  tx: Transaction, tid: string, c: { readonly intakeItemId: string; readonly createdAt: Date },
): Promise<FollowUpPrompt> {
  const company = companyFactsForPrompt(await readCompanyFacts(tx, tid));
  const r = (await qOne<{
    customer: string; notes: string | null; starts_at: Date | null; ends_at: Date | null; time_zone: string | null;
  }>(tx, `SELECT coalesce(c.display_name, i.submitted_name) AS customer, i.notes, b.starts_at, b.ends_at, r.time_zone
    FROM intake_items i JOIN crm_contacts c ON c.tenant_id=i.tenant_id AND c.id=i.contact_id
    LEFT JOIN bookings b ON b.tenant_id=i.tenant_id AND b.intake_item_id=i.id AND b.status='confirmed'
    LEFT JOIN booking_resources r ON r.tenant_id=b.tenant_id AND r.id=b.resource_id WHERE i.tenant_id=$1 AND i.id=$2`,
  [tid, c.intakeItemId]))!;
  return {
    company, customerName: r.customer, requestedAt: c.createdAt.toISOString(), notes: r.notes,
    booking: r.starts_at && r.ends_at
      ? { startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(), timeZone: r.time_zone ?? "UTC" } : null,
  };
}
