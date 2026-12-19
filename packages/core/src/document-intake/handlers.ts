// DL-3..DL-15: document intake action handlers through the shared dispatcher.
import {
  CATALOG_INTAKE_APPLY_ACTION, CATALOG_INTAKE_DISCARD_ACTION, CATALOG_INTAKE_FAIL_ACTION,
  CATALOG_INTAKE_RESULT_ACTION, CATALOG_INTAKE_UPLOAD_ACTION, Conflict, DOCUMENT_INTAKE_JOB_TARGET,
  INTAKE_MAX_PAGES, NotFound, TenantDenied, ValidationFailed, doclingResultSchema,
  intakeApplyCommandSchema, intakeDiscardCommandSchema, intakeFailCommandSchema,
  intakeResultCommandSchema, intakeUploadCommandSchema,
  type CatalogFields, type DoclingResult, type IntakeWorkerOutcome, type JsonValue,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { assertActorJob, assertJobId, insertUnique, leaseLost, many, one, targetResolver } from "../automation/worker-loop.js";
import { getBusinessProfile } from "../business/handlers.js";
import { clockInstant, parseOrFail, pgCode, pgConstraint } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { buildDiff, countOps, diffDigest, mapResult, resultDigest, type LiveItem } from "./mapping.js";

export const intakeWorkerActorId = (tenantId: string): string => derivedId(tenantId, "document-intake-worker", "actor");
export const intakeJobId = (tenantId: string, key: string): string => derivedId(tenantId, key, "document_intake_job");
export type IntakeDispatchConfig = { readonly intakeResult?: unknown };
export const INTAKE_SOURCE = "document_intake";
const CHUNK = 100;

const resolveJob = targetResolver(DOCUMENT_INTAKE_JOB_TARGET, {
  message: "Document intake actions require a document_intake_job target", checkTenant: true,
});

interface JobState {
  status: string; attempts: number; lease_token: string | null;
  lease_expires_at: Date | null; diff_digest: string | null;
}
async function lockJob(tx: Transaction, tenantId: string, jobId: string): Promise<JobState> {
  const job = await one<JobState>(tx,
    `SELECT status::text AS status, attempts, lease_token, lease_expires_at, diff_digest
       FROM document_intake_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [tenantId, jobId]);
  if (!job) throw new NotFound();
  return job;
}
const requireLease = (job: JobState, token: string, attempt: number, at: string) => {
  if (job.status !== "claimed" || job.lease_token !== token || job.attempts !== attempt
    || job.lease_expires_at === null || job.lease_expires_at.getTime() <= new Date(at).getTime()) throw leaseLost();
};
const notInReview = () => new Conflict("The job is not waiting for review", { reason: "intake_not_in_review" });

export const uploadIntakeHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(intakeUploadCommandSchema, command);
    assertJobId(command.target.id, payload.jobId);
    await insertUnique(tx,
      `INSERT INTO document_intake_jobs
         (tenant_id,id,target_kind,source,filename,file_sha256,byte_length,status,created_by,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8,$9)`,
      [binding.tenantId, payload.jobId, payload.targetKind, payload.source, payload.filename,
        payload.fileSha256, payload.byteLength, binding.actorId, clockInstant(now)]);
    return {
      result: { jobId: payload.jobId, status: "queued" } as JsonValue,
      event: { type: "catalog.intake.queued", payload: { jobId: payload.jobId } },
    };
  },
};

export const failIntakeHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(intakeFailCommandSchema, command);
    assertActorJob(binding.actorId, intakeWorkerActorId(binding.tenantId), command.target.id, payload.jobId);
    const at = clockInstant(now);
    requireLease(await lockJob(tx, binding.tenantId, payload.jobId), payload.leaseToken, payload.attempt, at);
    await tx.query(
      "UPDATE document_intake_jobs SET status='failed', failure_reason=$3, finished_at=$4 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, payload.jobId, payload.reason, at]);
    const outcome: IntakeWorkerOutcome = {
      jobId: payload.jobId, status: "failed",
      failureReason: payload.reason as IntakeWorkerOutcome["failureReason"], diffDigest: null, counts: null,
    };
    return {
      result: outcome as unknown as JsonValue,
      event: { type: "catalog.intake.failed", payload: { jobId: payload.jobId, reason: payload.reason } },
    };
  },
};

interface LiveRow {
  id: string; sku: string; title: string; description: string; price_minor: string;
  currency: string; attributes: Record<string, string>; active: boolean; revision: number;
}

export const resultIntakeHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now, generateId, config }) {
    const { payload } = parseOrFail(intakeResultCommandSchema, command);
    assertActorJob(binding.actorId, intakeWorkerActorId(binding.tenantId), command.target.id, payload.jobId);
    const result: DoclingResult = parseOrFail(doclingResultSchema, (config as IntakeDispatchConfig).intakeResult);
    const matches = resultDigest(result) === payload.resultDigest
      && result.pageCount === payload.pageCount && result.parserVersion === payload.parserVersion;
    if (!matches) throw new ValidationFailed("The result does not match its digest");
    if (result.pageCount > INTAKE_MAX_PAGES) throw new ValidationFailed("The document has too many pages");
    const at = clockInstant(now);
    requireLease(await lockJob(tx, binding.tenantId, payload.jobId), payload.leaseToken, payload.attempt, at);
    const mapped = mapResult(result, (await getBusinessProfile(tx, binding.tenantId)).currency);
    const skus = [...new Set(mapped.flatMap((r) => (r.fields ? [r.fields.sku] : [])))];
    const live = new Map<string, LiveItem>();
    if (skus.length > 0) {
      const found = await many<LiveRow>(tx,
        `SELECT id, sku, title, description, price_minor::text AS price_minor, currency, attributes, active, revision
           FROM catalog_items WHERE tenant_id=$1 AND sku = ANY($2::text[])`, [binding.tenantId, skus]);
      for (const r of found) live.set(r.sku, {
        id: r.id, revision: r.revision,
        fields: {
          sku: r.sku, title: r.title, description: r.description, priceMinor: Number(r.price_minor),
          currency: r.currency, attributes: r.attributes, active: r.active,
        },
      });
    }
    const rows = buildDiff(mapped, live), digest = diffDigest(rows);
    await tx.query(
      `UPDATE document_intake_jobs SET status='review', page_count=$3, parser_version=$4, diff_digest=$5
        WHERE tenant_id=$1 AND id=$2`,
      [binding.tenantId, payload.jobId, result.pageCount, result.parserVersion, digest]);
    for (let from = 0; from < rows.length; from += CHUNK) {
      const values: unknown[] = [];
      const tuples = rows.slice(from, from + CHUNK).map((r, i) => {
        const b = i * 13;
        values.push(binding.tenantId, generateId(), payload.jobId, r.rowIndex, r.diffOp, r.invalidReason,
          r.existingTargetId, r.existingRevision,
          JSON.stringify({ proposed: r.proposed, current: r.current, changedFields: r.changedFields, cells: r.cells }),
          r.pageNo, JSON.stringify(r.bbox), r.snippet, r.included);
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5}::intake_diff_op,$${b + 6},$${b + 7},`
          + `$${b + 8},$${b + 9}::jsonb,$${b + 10},$${b + 11}::jsonb,$${b + 12},$${b + 13})`;
      });
      await tx.query(
        `INSERT INTO document_intake_rows (tenant_id,id,job_id,row_index,diff_op,invalid_reason,
           existing_target_id,existing_revision,proposed_payload,page_no,bbox,source_snippet,included)
         VALUES ${tuples.join(",")}`, values);
    }
    const counts = countOps(rows);
    const outcome: IntakeWorkerOutcome = {
      jobId: payload.jobId, status: "review", failureReason: null, diffDigest: digest, counts,
    };
    return {
      result: outcome as unknown as JsonValue,
      event: { type: "catalog.intake.review", payload: { jobId: payload.jobId, ...counts } },
    };
  },
};

interface StoredRow {
  id: string; row_index: number; diff_op: string; existing_target_id: string | null;
  existing_revision: number | null; proposed_payload: { proposed: CatalogFields | null }; page_no: number;
}

export const applyIntakeHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now, generateId }) {
    const { payload } = parseOrFail(intakeApplyCommandSchema, command);
    assertJobId(command.target.id, payload.jobId);
    const at = clockInstant(now);
    const job = await lockJob(tx, binding.tenantId, payload.jobId);
    if (job.status !== "review") throw notInReview();
    if (job.diff_digest !== payload.diffDigest)
      throw new Conflict("The proposed changes changed", { reason: "intake_changed" });
    const rows = await many<StoredRow>(tx,
      `SELECT id, row_index, diff_op::text AS diff_op, existing_target_id, existing_revision, proposed_payload, page_no
         FROM document_intake_rows WHERE tenant_id=$1 AND job_id=$2 AND id = ANY($3::uuid[]) ORDER BY row_index`,
      [binding.tenantId, payload.jobId, payload.includedRowIds]);
    if (rows.length !== payload.includedRowIds.length)
      throw new ValidationFailed("A listed row is not part of this job");
    let inserted = 0, updated = 0;
    for (const row of rows) {
      const f = row.proposed_payload.proposed;
      if ((row.diff_op !== "insert" && row.diff_op !== "update") || !f)
        throw new ValidationFailed("Only new and changed rows can be applied");
      let itemId: string;
      if (row.diff_op === "insert") {
        itemId = generateId();
        await tx.query(
          `INSERT INTO catalog_items
             (tenant_id,id,sku,title,description,price_minor,currency,attributes,active,revision,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,1,$10,$10)`,
          [binding.tenantId, itemId, f.sku, f.title, f.description, f.priceMinor, f.currency,
            JSON.stringify(f.attributes), f.active, at]);
        inserted += 1;
      } else {
        itemId = row.existing_target_id!;
        const done = await tx.query(
          `UPDATE catalog_items SET title=$4, description=$5, price_minor=$6, currency=$7,
             attributes=$8::jsonb, active=$9, revision=revision+1, updated_at=$10
           WHERE tenant_id=$1 AND id=$2 AND revision=$3`,
          [binding.tenantId, itemId, row.existing_revision, f.title, f.description, f.priceMinor, f.currency,
            JSON.stringify(f.attributes), f.active, at]);
        if (done.rowCount !== 1)
          throw new Conflict("The catalog item changed since the review", { reason: "intake_target_changed" });
        updated += 1;
      }
      await tx.query(
        `INSERT INTO source_records
           (tenant_id,id,subject_type,subject_id,source,source_ref,observed_at,fresh_until,revision,recorded_by,recorded_at,updated_at)
         VALUES ($1,$2,'catalog_item',$3,$4,$5,$6,NULL,1,$7,$6,$6)
         ON CONFLICT (tenant_id,subject_type,subject_id,source) DO UPDATE
           SET source_ref=EXCLUDED.source_ref, observed_at=EXCLUDED.observed_at, fresh_until=NULL,
               revision=source_records.revision+1, updated_at=EXCLUDED.updated_at`,
        [binding.tenantId, derivedId(binding.tenantId, "catalog_item", itemId, INTAKE_SOURCE, "source-record"),
          itemId, INTAKE_SOURCE, `${payload.jobId}:p${row.page_no}#r${row.row_index}`, at, binding.actorId]);
    }
    await tx.query("UPDATE document_intake_rows SET included=false WHERE tenant_id=$1 AND job_id=$2 AND included",
      [binding.tenantId, payload.jobId]);
    await tx.query(
      "UPDATE document_intake_rows SET included=true WHERE tenant_id=$1 AND job_id=$2 AND id = ANY($3::uuid[])",
      [binding.tenantId, payload.jobId, payload.includedRowIds]);
    await tx.query("UPDATE document_intake_jobs SET status='applied', finished_at=$3 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, payload.jobId, at]);
    return {
      result: { jobId: payload.jobId, status: "applied", inserted, updated } as JsonValue,
      event: { type: "catalog.intake.applied", payload: { jobId: payload.jobId, inserted, updated } },
    };
  },
  mapError: (error) => pgCode(error) === "23505" && pgConstraint(error) === "catalog_items_sku_unique"
    ? new Conflict("A catalog item with that SKU now exists", { reason: "intake_target_changed" }) : undefined,
};

export const discardIntakeHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now }) {
    const { payload } = parseOrFail(intakeDiscardCommandSchema, command);
    assertJobId(command.target.id, payload.jobId);
    if ((await lockJob(tx, binding.tenantId, payload.jobId)).status !== "review") throw notInReview();
    await tx.query("UPDATE document_intake_jobs SET status='discarded', finished_at=$3 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, payload.jobId, clockInstant(now)]);
    return {
      result: { jobId: payload.jobId, status: "discarded" } as JsonValue,
      event: { type: "catalog.intake.discarded", payload: { jobId: payload.jobId } },
    };
  },
};

export const documentIntakeHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [CATALOG_INTAKE_UPLOAD_ACTION]: uploadIntakeHandler,
  [CATALOG_INTAKE_RESULT_ACTION]: resultIntakeHandler,
  [CATALOG_INTAKE_FAIL_ACTION]: failIntakeHandler,
  [CATALOG_INTAKE_APPLY_ACTION]: applyIntakeHandler,
  [CATALOG_INTAKE_DISCARD_ACTION]: discardIntakeHandler,
});
