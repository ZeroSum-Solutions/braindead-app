// source.observe (approvals.md F-4, F-5): keep newest observation per subject and source.
import * as C from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { pgErrCode, pgErrConstraint, qFirst } from "../common.js";
import { clockInstant, idInUse, parseOrFail, tenantVisible } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { SOURCE_SUBJECTS, sourceColumns, sourceRecord, subjectExists, type SourceRow } from "./records.js";

export const observeSourceHandler: ActionHandler = {
  async resolveTarget(tx, target) {
    if (target.type !== "source_record") throw new C.ValidationFailed("source.observe requires a source_record target");
    return (await tenantVisible(tx, target.tenantId)) ? { tenantId: target.tenantId, type: "source_record", id: target.id } : null;
  },
  async handle({ tx, command, binding: { tenantId, actorId }, now }) {
    const recordedAt = clockInstant(now), { payload: p } = parseOrFail(C.observeSourceCommandSchema, command);
    await requireMember(tx, tenantId, actorId, SOURCE_SUBJECTS[p.subject.type].permission);
    if (!(await subjectExists(tx, tenantId, p.subject))) throw new C.TenantDenied("Subject is not owned by this tenant");
    // Bind instants as ISO strings so year-0001 dates do not shift by local mean time.
    const observedAt = p.observedAt ?? recordedAt, observedMs = Date.parse(observedAt);
    if (observedMs > now.getTime()) throw new C.ValidationFailed("observedAt is later than the server clock");
    const freshUntil = p.freshForMinutes === undefined ? null : new Date(observedMs + p.freshForMinutes * 60_000).toISOString();
    if (freshUntil !== null && !C.supportedInstantSchema.safeParse(freshUntil).success)
      throw new C.ValidationFailed("freshUntil is later than 9999-12-31T23:59:59.999Z");
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
      [`source-record:${tenantId}:${p.subject.type}:${p.subject.id}:${p.source}`]);
    const stored = await qFirst<SourceRow>(tx, `SELECT ${sourceColumns} FROM source_records
      WHERE tenant_id=$1 AND subject_type=$2::source_subject_type AND subject_id=$3 AND source=$4 FOR UPDATE`,
      [tenantId, p.subject.type, p.subject.id, p.source]);
    let row: SourceRow, applied = true;
    if (!stored)
      row = (await qFirst<SourceRow>(tx, `INSERT INTO source_records (tenant_id,id,subject_type,subject_id,source,source_ref,
          observed_at,fresh_until,revision,recorded_by,recorded_at,updated_at)
        VALUES ($1,$2,$3::source_subject_type,$4,$5,$6,$7,$8,1,$9,$10,$10) RETURNING ${sourceColumns}`,
        [tenantId, p.sourceRecordId, p.subject.type, p.subject.id, p.source,
          p.sourceRef ?? null, observedAt, freshUntil, actorId, recordedAt]))!;
    else if (stored.id !== p.sourceRecordId) throw idInUse("source record");
    else if (observedMs <= stored.observed_at.getTime()) { row = stored; applied = false; } // F-5: never regress.
    else
      row = (await qFirst<SourceRow>(tx, `UPDATE source_records SET source_ref=$3,observed_at=$4,fresh_until=$5,revision=revision+1,
          updated_at=GREATEST($6,recorded_at) WHERE tenant_id=$1 AND id=$2 RETURNING ${sourceColumns}`,
        [tenantId, stored.id, p.sourceRef ?? null, observedAt, freshUntil, recordedAt]))!;
    const record = sourceRecord(row, now);
    return { result: { record, applied },
      event: { type: "source.observed", payload: { sourceRecordId: record.id, subject: record.subject, source: record.source, applied } } };
  },
  mapError: (err) => pgErrCode(err) !== "23505" ? undefined : pgErrConstraint(err) === "source_records_pkey" ? idInUse("source record")
    : new C.Conflict("The source record changed concurrently", { reason: "concurrent_update" }),
};
export const sourceHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({ "source.observe": observeSourceHandler });
