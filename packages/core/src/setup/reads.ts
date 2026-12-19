// Industry template setup reads (IT-4, IT-6); RLS scopes rows.
import {
  INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, industryTemplatePreview,
  type AppliedSetup, type IndustryTemplateId, type JsonValue, type SetupRead,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";

interface SetupRow {
  template_id: IndustryTemplateId; template_version: number; action_id: string; pipeline_id: string;
  resource_id: string; booking_page_id: string; applied_at: Date; page_title: string; published: boolean;
}
export interface StoredSetup { readonly setup: AppliedSetup; readonly actionId: string; }
export async function loadSetup(
  tx: Transaction, tenantId: string, pageUrl: (pageId: string) => string | null = () => null,
): Promise<StoredSetup | null> {
  const r = (await tx.query<SetupRow>(
    `SELECT s.template_id,s.template_version,s.action_id,s.pipeline_id,s.resource_id,
            s.booking_page_id,s.applied_at,p.title AS page_title,p.published
       FROM tenant_setups s JOIN booking_pages p ON p.tenant_id=s.tenant_id AND p.id=s.booking_page_id
      WHERE s.tenant_id=$1`, [tenantId])).rows[0];
  return r ? { actionId: r.action_id, setup: {
    templateId: r.template_id, templateVersion: r.template_version, appliedAt: r.applied_at.toISOString(),
    pipelineId: r.pipeline_id, resourceId: r.resource_id, bookingPageId: r.booking_page_id,
    bookingPageTitle: r.page_title, bookingUrl: pageUrl(r.booking_page_id), published: r.published,
  } } : null;
}
export const storedApplyResult = async (tx: Transaction, tenantId: string, actionId: string): Promise<JsonValue | null> =>
  (await tx.query<{ result: JsonValue }>("SELECT result FROM actions WHERE tenant_id=$1 AND id=$2",
    [tenantId, actionId])).rows[0]?.result ?? null;
export async function readSetup(
  tx: Transaction, tenantId: string, pageUrl?: (pageId: string) => string | null,
): Promise<SetupRead> {
  const stored = await loadSetup(tx, tenantId, pageUrl);
  const timeZone = (await tx.query<{ time_zone: string | null }>(
    "SELECT time_zone FROM business_profiles WHERE tenant_id=$1", [tenantId])).rows[0]?.time_zone ?? null;
  return { applied: stored?.setup ?? null, timeZone,
    templates: INDUSTRY_TEMPLATE_IDS.map((id) => industryTemplatePreview(INDUSTRY_TEMPLATES[id])) };
}
