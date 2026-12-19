// M3b source records (approvals.md F-1..F-8).
import { Conflict, type Permission, type SourceRecord, type SourceSubject, type SourceSubjectType } from "@zs/contracts";
import type { Transaction } from "@zs/db";

type Meta = { readonly table: string; readonly permission: Permission };
export const SOURCE_SUBJECTS: Readonly<Record<SourceSubjectType, Meta>> = Object.freeze({
  contact: { table: "crm_contacts", permission: "customers" }, deal: { table: "crm_deals", permission: "customers" },
  booking: { table: "bookings", permission: "calendar" }, booking_resource: { table: "booking_resources", permission: "calendar" },
  intake_item: { table: "intake_items", permission: "intake" }, catalog_item: { table: "catalog_items", permission: "publish" },
  knowledge_entry: { table: "knowledge_entries", permission: "agents" }, media_asset: { table: "media_assets", permission: "publish" },
});
export interface SourceRow {
  id: string; tenant_id: string; subject_type: SourceSubjectType; subject_id: string; source: string;
  source_ref: string | null; observed_at: Date; fresh_until: Date | null; revision: number;
  recorded_by: string; recorded_at: Date; updated_at: Date;
}
export const sourceColumns = "id,tenant_id,subject_type::text AS subject_type,subject_id,source,source_ref,"
  + "observed_at,fresh_until,revision,recorded_by,recorded_at,updated_at";
export const isFresh = (r: Pick<SourceRow, "fresh_until">, now: Date) =>
  r.fresh_until === null || now.getTime() < r.fresh_until.getTime();
export const sourceRecord = (r: SourceRow, now: Date): SourceRecord => ({
  id: r.id, tenantId: r.tenant_id, subject: { type: r.subject_type, id: r.subject_id }, source: r.source,
  sourceRef: r.source_ref, observedAt: r.observed_at.toISOString(), freshUntil: r.fresh_until?.toISOString() ?? null,
  fresh: isFresh(r, now), revision: r.revision, recordedBy: r.recorded_by,
  recordedAt: r.recorded_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
export const subjectExists = async (tx: Transaction, tId: string, s: SourceSubject) =>
  (await tx.query(`SELECT 1 FROM ${SOURCE_SUBJECTS[s.type].table} WHERE tenant_id=$1 AND id=$2`, [tId, s.id])).rowCount === 1;
export const listSourceRecords = async (tx: Transaction, tId: string, s: SourceSubject, now: Date) => {
  const sql = `SELECT ${sourceColumns} FROM source_records
    WHERE tenant_id=$1 AND subject_type=$2::source_subject_type AND subject_id=$3 ORDER BY observed_at DESC,source`;
  return (await tx.query<SourceRow>(sql, [tId, s.type, s.id])).rows.map((r) => sourceRecord(r, now));
};
export async function requireFresh(
  tx: Transaction, tId: string, s: SourceSubject, now: Date, opts: { readonly source?: string } = {},
): Promise<SourceRecord> {
  const fresh = (await listSourceRecords(tx, tId, s, now))
    .find((r) => r.fresh && (opts.source === undefined || r.source === opts.source));
  if (!fresh) throw new Conflict("No fresh source backs this record", { reason: "stale_source" });
  return fresh;
}
