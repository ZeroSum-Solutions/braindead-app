// M1 tenant-scoped CRM reads (runs inside ScopedDatabase.tenant RLS).
import {
  NotFound, type ContactPage, type ContactRecord, type DealPage,
  type ListContactsQuery, type ListDealsQuery, type PipelineSummary, type StageOutcome,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll } from "../common.js";
import { contactColumns, contactRecord, loadConsents, type ContactRow } from "../crm/rows.js";
import { dealSummary, dealSummaryColumns, type DealSummaryRow } from "../deals/details.js";
import { cursorAfter, decodeCursor, microsToTimestamp, pageWithCursor, timestampToMicros, type CursorKind } from "./cursor.js";

export const likePattern = (search: string): string => `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
const withConsent = async (tx: Transaction, tenantId: string, rows: readonly ContactRow[]): Promise<ContactRecord[]> => {
  const byContact = await loadConsents(tx, tenantId, rows.map((r) => r.id));
  return rows.map((r) => contactRecord(r, byContact.get(r.id) ?? new Map()));
};
const CONTACT_NAME_KEY = "lower(coalesce(display_name, normalized_email, e164_phone))"; // Matches index crm_contacts_tenant_name.
export async function listContacts(tx: Transaction, tenantId: string, query: ListContactsQuery): Promise<ContactPage> {
  const search = query.search ? likePattern(query.search) : null, ids = query.ids ? query.ids.toLowerCase().split(",") : null;
  const kind: CursorKind = query.sort === "name" ? "contacts.name" : "contacts.recent";
  const cursor = decodeCursor(kind, query), byName = kind === "contacts.name";
  const pos = !cursor ? "" : byName ? `AND ${cursorAfter(CONTACT_NAME_KEY, "asc", "$6::text", "$7")}`
    : `AND ${cursorAfter("created_at", "desc", microsToTimestamp("$6"), "$7")}`;
  const rows = await qAll<ContactRow & { sort_value: string }>(tx,
    `SELECT ${contactColumns}, ${byName ? CONTACT_NAME_KEY : timestampToMicros("created_at")} AS sort_value
       FROM crm_contacts WHERE tenant_id=$1
        AND ($4::text IS NULL OR display_name ILIKE $4 OR normalized_email ILIKE $4 OR e164_phone ILIKE $4)
        AND ($5::uuid[] IS NULL OR id = ANY($5)) ${pos}
      ORDER BY ${byName ? `${CONTACT_NAME_KEY}, id` : "created_at DESC, id"} LIMIT $2 OFFSET $3`,
    [tenantId, query.limit + 1, query.offset, search, ids, ...(cursor ?? [])]);
  const records = await withConsent(tx, tenantId, rows);
  return pageWithCursor(rows.map((r, i) => ({ id: r.id, sort_value: r.sort_value, record: records[i]! })), query, kind, (x) => x.record);
}
export async function getContact(tx: Transaction, tenantId: string, id: string): Promise<ContactRecord> {
  const [contact] = await withConsent(tx, tenantId,
    await qAll<ContactRow>(tx, `SELECT ${contactColumns} FROM crm_contacts WHERE tenant_id=$1 AND id=$2`, [tenantId, id]));
  if (!contact) throw new NotFound("Contact not found");
  return contact;
}
export async function listDeals(tx: Transaction, tenantId: string, query: ListDealsQuery): Promise<DealPage> {
  const cursor = decodeCursor("deals.recent", query);
  const pos = cursor ? `AND ${cursorAfter("updated_at", "desc", microsToTimestamp("$6"), "$7")}` : "";
  const rows = await qAll<DealSummaryRow & { sort_value: string }>(tx,
    `SELECT ${dealSummaryColumns}, ${timestampToMicros("updated_at")} AS sort_value
       FROM crm_deals WHERE tenant_id=$1 AND ($2::uuid IS NULL OR pipeline_id=$2)
        AND ($5::uuid IS NULL OR contact_id=$5) ${pos} ORDER BY updated_at DESC, id LIMIT $3 OFFSET $4`,
    [tenantId, query.pipelineId ?? null, query.limit + 1, query.offset, query.contactId ?? null, ...(cursor ?? [])]);
  return pageWithCursor(rows, query, "deals.recent", dealSummary);
}
/** hub-access.md H-5: unbounded lists capped in SQL. */
export const PIPELINE_LIMIT = 200, STAGE_ROW_LIMIT = 2_000;
interface PipelineStageRow {
  pipeline_id: string; pipeline_name: string; id: string | null; name: string | null;
  position: number | null; outcome: StageOutcome | null; archived_at: Date | null;
}
/** C-32: live stages in `stages`, archived in `archivedStages`, ordered by position then ID. */
async function queryPipelines(tx: Transaction, fromSql: string, orderSql: string, params: readonly unknown[]) {
  const rows = await qAll<PipelineStageRow>(tx,
    `SELECT p.id AS pipeline_id, p.name AS pipeline_name, s.id, s.name, s.position, s.outcome, s.archived_at
       FROM ${fromSql} LEFT JOIN crm_stages s ON s.tenant_id = p.tenant_id AND s.pipeline_id = p.id
      ORDER BY ${orderSql} s.position, s.id LIMIT $${params.length + 1}`, [...params, STAGE_ROW_LIMIT]);
  const pipelines = new Map<string, PipelineSummary>();
  for (const r of rows) {
    const p = pipelines.get(r.pipeline_id) ?? { id: r.pipeline_id, name: r.pipeline_name, stages: [], archivedStages: [] };
    if (r.id !== null && r.name !== null && r.position !== null && r.outcome !== null)
      (r.archived_at === null ? p.stages : p.archivedStages).push({ id: r.id, name: r.name, position: r.position, outcome: r.outcome });
    pipelines.set(r.pipeline_id, p);
  }
  return [...pipelines.values()];
}
export const listPipelines = (tx: Transaction, tenantId: string): Promise<PipelineSummary[]> => queryPipelines(tx,
  "(SELECT tenant_id, id, name FROM crm_pipelines WHERE tenant_id=$1 ORDER BY name, id LIMIT $2) p",
  "p.name, p.id,", [tenantId, PIPELINE_LIMIT]);
export const getPipeline = async (tx: Transaction, tenantId: string, pipelineId: string) =>
  (await queryPipelines(tx, "(SELECT tenant_id, id, name FROM crm_pipelines WHERE tenant_id=$1 AND id=$2) p", "",
    [tenantId, pipelineId]))[0];
