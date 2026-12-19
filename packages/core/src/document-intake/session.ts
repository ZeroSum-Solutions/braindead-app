// DL-3..DL-16: document intake member (owner `publish`) and worker (lease-token) session doors.
import { createHash } from "node:crypto";
import {
  CATALOG_INTAKE_APPLY_ACTION, CATALOG_INTAKE_DISCARD_ACTION, CATALOG_INTAKE_FAIL_ACTION,
  CATALOG_INTAKE_RESULT_ACTION, CATALOG_INTAKE_UPLOAD_ACTION, Conflict, DOCUMENT_INTAKE_JOB_TARGET,
  DOCUMENT_INTAKE_WORKER_PREFIX, INTAKE_FILE_RETENTION_MS, INTAKE_LEASE_MS, INTAKE_MAX_ATTEMPTS,
  INTAKE_MAX_BYTES, INTAKE_MAX_PAGES, NotFound, Refused, claimedIntakeJobSchema, doclingResultSchema,
  filenameSchema, idempotencyKeySchema, intakeApplyPayloadSchema, intakeApplyRequestSchema,
  intakeFailPayloadSchema, intakeFailRequestSchema, intakeJobDetailSchema, intakeJobListSchema,
  intakeResultPayloadSchema, intakeUploadPayloadSchema, uuidSchema,
  type Bbox, type CatalogFields, type ClaimedIntakeJob, type IntakeDiscardResult, type IntakeJob,
  type IntakeJobDetail, type IntakeJobList, type IntakeRow, type IntakeUploadResult, type IntakeWorkerOutcome,
} from "@zs/contracts";
import { dispatchAs, memberTx } from "../automation/session-helpers.js";
import {
  actionCommand, clockNow, findLeaseRow, leaseLost, many, one, optIso, requirePlatform,
} from "../automation/worker-loop.js";
import { iso } from "../crm/rows.js";
import { toJson } from "../edge/dispatch-util.js";
import { validationError } from "../edge/errors.js";
import { createSession, memberDispatch, parseInput, type EdgeDependencies, type Principal } from "../edge/session.js";
import { intakeJobId, intakeWorkerActorId, type IntakeDispatchConfig } from "./handlers.js";
import { resultDigest } from "./mapping.js";
import { intakeFilePath, type IntakeFileStore } from "./port.js";

export interface DocumentIntakeConfig { readonly store: IntakeFileStore }
export interface UploadInput {
  readonly bytes: Uint8Array; readonly filename: unknown; readonly contentType: string | null | undefined;
}
interface Lease {
  readonly tenantId: string; readonly jobId: string; readonly attempt: number;
  readonly status: string; readonly fileSha256: string; readonly expired: boolean;
}
interface JobRow {
  id: string; target_kind: IntakeJob["targetKind"]; source: string; filename: string; byte_length: number;
  page_count: number | null; status: IntakeJob["status"]; failure_reason: IntakeJob["failureReason"];
  parser_version: string | null; diff_digest: string | null; created_at: Date; finished_at: Date | null;
  n_insert: number; n_update: number; n_unchanged: number; n_invalid: number;
}
interface StoredRowView {
  id: string; row_index: number; diff_op: IntakeRow["diffOp"]; invalid_reason: IntakeRow["invalidReason"];
  existing_target_id: string | null; existing_revision: number | null;
  proposed_payload: { proposed: CatalogFields | null; current: CatalogFields | null; changedFields: string[]; cells: string[] };
  page_no: number; bbox: Bbox; source_snippet: string; included: boolean;
}

const JOB_SELECT = `SELECT j.id, j.target_kind::text AS target_kind, j.source, j.filename, j.byte_length, j.page_count,
  j.status::text AS status, j.failure_reason, j.parser_version, j.diff_digest, j.created_at, j.finished_at,
  count(r.id) FILTER (WHERE r.diff_op='insert')::int AS n_insert, count(r.id) FILTER (WHERE r.diff_op='update')::int AS n_update,
  count(r.id) FILTER (WHERE r.diff_op='unchanged')::int AS n_unchanged, count(r.id) FILTER (WHERE r.diff_op='invalid')::int AS n_invalid
  FROM document_intake_jobs j LEFT JOIN document_intake_rows r ON r.tenant_id=j.tenant_id AND r.job_id=j.id`;
const jobOf = (r: JobRow): IntakeJob => ({
  id: r.id, targetKind: r.target_kind, source: r.source, filename: r.filename, byteLength: r.byte_length,
  pageCount: r.page_count, status: r.status, failureReason: r.failure_reason, parserVersion: r.parser_version,
  diffDigest: r.diff_digest, counts: { insert: r.n_insert, update: r.n_update, unchanged: r.n_unchanged, invalid: r.n_invalid },
  createdAt: iso(r.created_at), finishedAt: optIso(r.finished_at),
});
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const WORKER_ACTIONS = [CATALOG_INTAKE_RESULT_ACTION, CATALOG_INTAKE_FAIL_ACTION];

export function createDocumentIntakeSession(deps: EdgeDependencies, config: DocumentIntakeConfig) {
  const now = () => clockNow(deps.clock);
  const platform = () => requirePlatform(deps.db, "document intake worker");
  async function activeLease(jobId: string, token: string, allowSettled: boolean): Promise<Lease> {
    const found = await findLeaseRow<{
      tenant_id: string; attempts: number; status: string; file_sha256: string; lease_expires_at: Date | null;
    }>(deps, "document intake worker", "document_intake_jobs",
      "tenant_id, attempts, status::text AS status, file_sha256, lease_expires_at", jobId, token);
    if (!found) throw leaseLost();
    const { row } = found;
    const expired = row.lease_expires_at === null || row.lease_expires_at.getTime() <= now().getTime();
    if (row.status === "claimed" ? expired : !allowSettled) throw leaseLost();
    return { tenantId: row.tenant_id, jobId: found.id, attempt: row.attempts, status: row.status, fileSha256: row.file_sha256, expired };
  }
  const workerDispatch = (held: Lease, actionType: string, key: string, payload: unknown, cfg?: IntakeDispatchConfig) =>
    dispatchAs(deps, held.tenantId, intakeWorkerActorId(held.tenantId), WORKER_ACTIONS,
      actionType, DOCUMENT_INTAKE_JOB_TARGET, held.jobId, key, payload, cfg);
  const failJob = async (held: Lease, token: string, reason: IntakeWorkerOutcome["failureReason"]) =>
    (await workerDispatch(held, CATALOG_INTAKE_FAIL_ACTION, `document-intake:${held.jobId}:${held.attempt}:fail`,
      intakeFailPayloadSchema.parse({ jobId: held.jobId, attempt: held.attempt, leaseToken: token, reason })))
      .result as unknown as IntakeWorkerOutcome;

  return {
    forMember(principal: Principal) {
      const tenantId = uuidSchema.parse(principal.tenantId), actorId = uuidSchema.parse(principal.actorId);
      const asOwner = memberTx(deps, tenantId, actorId, "publish");
      const run = memberDispatch(deps, { tenantId, actorId });
      const cmd = (actionType: string, jobId: string, key: string, payload: unknown) =>
        actionCommand(tenantId, actionType, DOCUMENT_INTAKE_JOB_TARGET, jobId, key, toJson(payload));

      async function readJob(jobId: string): Promise<IntakeJobDetail> {
        const id = uuidSchema.safeParse(jobId);
        if (!id.success) throw new NotFound();
        const found = await asOwner(async (tx) => {
          const job = await one<JobRow>(tx,
            `${JOB_SELECT} WHERE j.tenant_id=$1 AND j.id=$2 GROUP BY j.tenant_id, j.id`, [tenantId, id.data]);
          if (!job) return null;
          const rows = await many<StoredRowView>(tx,
            `SELECT id, row_index, diff_op::text AS diff_op, invalid_reason, existing_target_id, existing_revision,
                    proposed_payload, page_no, bbox, source_snippet, included
               FROM document_intake_rows WHERE tenant_id=$1 AND job_id=$2 ORDER BY row_index`, [tenantId, id.data]);
          return { job, rows };
        });
        if (!found) throw new NotFound();
        return intakeJobDetailSchema.parse({
          ...jobOf(found.job),
          rows: found.rows.map((r): IntakeRow => ({
            id: r.id, rowIndex: r.row_index, diffOp: r.diff_op, invalidReason: r.invalid_reason,
            existingTargetId: r.existing_target_id, existingRevision: r.existing_revision,
            ...r.proposed_payload, pageNo: r.page_no, bbox: r.bbox, sourceSnippet: r.source_snippet, included: r.included,
          })),
        });
      }

      return {
        async upload(input: UploadInput, rawKey: unknown): Promise<IntakeUploadResult> {
          await asOwner(async () => undefined);
          const key = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
          const filename = parseInput(filenameSchema, input.filename, "filename");
          if ((input.contentType ?? "").split(";")[0]!.trim().toLowerCase() !== "application/pdf")
            throw validationError("Invalid request", [{ path: ["contentType"], message: "Upload a PDF" }]);
          if (input.bytes.byteLength > INTAKE_MAX_BYTES)
            throw new Refused(413, "file_too_large", "The file is over 20 MiB");
          if (input.bytes.byteLength < 5 || Buffer.from(input.bytes.subarray(0, 5)).toString("latin1") !== "%PDF-")
            throw validationError("Invalid request", [{ path: ["file"], message: "That file is not a PDF" }]);
          const fileSha256 = sha256(input.bytes), jobId = intakeJobId(tenantId, key);
          const payload = intakeUploadPayloadSchema.parse({
            jobId, targetKind: "catalog", source: "upload", filename, fileSha256, byteLength: input.bytes.byteLength,
          });
          // Replay skips storage so DL-16 deleted PDFs are never re-created; failed inserts keep objects (ZSB-13).
          const replay = await asOwner(async (tx) =>
            (await tx.query("SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, key])).rowCount !== 0);
          if (!replay) await config.store.put(intakeFilePath(tenantId, jobId, fileSha256), input.bytes);
          return (await run(cmd(CATALOG_INTAKE_UPLOAD_ACTION, jobId, key, payload))).result as unknown as IntakeUploadResult;
        },
        async list(limit = 50): Promise<IntakeJobList> {
          const rows = await asOwner((tx) => many<JobRow>(tx,
            `${JOB_SELECT} WHERE j.tenant_id=$1 GROUP BY j.tenant_id, j.id ORDER BY j.created_at DESC, j.id DESC LIMIT $2`,
            [tenantId, limit]));
          return intakeJobListSchema.parse({ items: rows.map(jobOf) });
        },
        get: readJob,
        async proposeApply(jobId: string, body: unknown, key: unknown) {
          const request = parseInput(intakeApplyRequestSchema, body), detail = await readJob(jobId);
          if (detail.status !== "review")
            throw new Conflict("The job is not waiting for review", { reason: "intake_not_in_review" });
          if (detail.diffDigest !== request.diffDigest)
            throw new Conflict("The proposed changes changed", { reason: "intake_changed" });
          const included = [...new Set(request.includedRowIds)].sort();
          const byId = new Map(detail.rows.map((r) => [r.id, r]));
          let inserts = 0, updates = 0;
          for (const id of included) {
            const row = byId.get(id);
            if (!row)
              throw validationError("Invalid request", [{ path: ["includedRowIds"], message: "A listed row is not part of this job" }]);
            if (row.diffOp === "insert") inserts += 1;
            else if (row.diffOp === "update") updates += 1;
            else {
              throw validationError("Invalid request", [
                { path: ["includedRowIds"], message: "Only new and changed rows can be applied" },
              ]);
            }
          }
          const payload = intakeApplyPayloadSchema.parse({ jobId: detail.id, includedRowIds: included, diffDigest: detail.diffDigest });
          return createSession(deps, { tenantId, actorId }).requestApproval({
            action: { actionType: CATALOG_INTAKE_APPLY_ACTION, target: { type: DOCUMENT_INTAKE_JOB_TARGET, id: detail.id }, payload },
            summary: `Add ${inserts} and change ${updates} catalog items from ${detail.filename}`.slice(0, 500),
            expiresInMinutes: 24 * 60,
          }, key);
        },
        async discard(jobId: string, rawKey: unknown): Promise<IntakeDiscardResult> {
          const id = uuidSchema.safeParse(jobId);
          if (!id.success) throw new NotFound();
          const key = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
          return (await run(cmd(CATALOG_INTAKE_DISCARD_ACTION, id.data, key, { jobId: id.data })))
            .result as unknown as IntakeDiscardResult;
        },
      };
    },
    worker: {
      async claim(): Promise<ClaimedIntakeJob | null> {
        const at = now(), stamp = iso(at);
        return platform()(async (tx) => {
          await tx.query(
            `UPDATE document_intake_jobs SET status='failed', failure_reason='worker_error', finished_at=$1
              WHERE id IN (SELECT id FROM document_intake_jobs WHERE status='claimed' AND lease_expires_at <= $1
                AND attempts >= $2 ORDER BY lease_expires_at, id LIMIT 20 FOR UPDATE SKIP LOCKED)`, [stamp, INTAKE_MAX_ATTEMPTS]);
          const due = await one<{ tenant_id: string; id: string }>(tx,
            `SELECT tenant_id, id FROM document_intake_jobs WHERE status='queued'
                OR (status='claimed' AND lease_expires_at <= $1 AND attempts < $2)
              ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [stamp, INTAKE_MAX_ATTEMPTS]);
          if (!due) return null;
          const leaseToken = deps.generateId(), leaseExpiresAt = iso(new Date(at.getTime() + INTAKE_LEASE_MS));
          const row = (await one<{ tenant_id: string; id: string; attempts: number; file_sha256: string; byte_length: number }>(tx,
            `UPDATE document_intake_jobs SET status='claimed', attempts=attempts+1, lease_token=$3, lease_expires_at=$4
              WHERE tenant_id=$1 AND id=$2 RETURNING tenant_id, id, attempts, file_sha256, byte_length`,
            [due.tenant_id, due.id, leaseToken, leaseExpiresAt]))!;
          return claimedIntakeJobSchema.parse({
            id: row.id, tenantId: row.tenant_id, attempt: row.attempts, fileSha256: row.file_sha256,
            byteLength: row.byte_length, maxPages: INTAKE_MAX_PAGES, leaseToken, leaseExpiresAt,
            filePath: `${DOCUMENT_INTAKE_WORKER_PREFIX}/jobs/${row.id}/file`,
          });
        });
      },
      async file(jobId: string, token: string): Promise<Uint8Array> {
        const held = await activeLease(jobId, token, false);
        const found = await config.store.read(intakeFilePath(held.tenantId, held.jobId, held.fileSha256));
        if (!found || sha256(found) !== held.fileSha256) throw new NotFound();
        return found;
      },
      async result(jobId: string, token: string, body: unknown): Promise<IntakeWorkerOutcome> {
        const held = await activeLease(jobId, token, true);
        const failure = intakeFailRequestSchema.safeParse(body);
        if (failure.success) return failJob(held, token, failure.data.reason);
        const parsed = doclingResultSchema.safeParse(body);
        if (!parsed.success) {
          if (held.status === "claimed") await failJob(held, token, "invalid_result");
          throw validationError("Invalid result", parsed.error.issues);
        }
        const r = parsed.data;
        if (r.pageCount > INTAKE_MAX_PAGES) return failJob(held, token, "too_many_pages");
        const payload = intakeResultPayloadSchema.parse({
          jobId: held.jobId, attempt: held.attempt, leaseToken: token, resultDigest: resultDigest(r),
          pageCount: r.pageCount, parserVersion: r.parserVersion,
        });
        return (await workerDispatch(held, CATALOG_INTAKE_RESULT_ACTION, `document-intake:${held.jobId}:${held.attempt}`,
          payload, { intakeResult: r })).result as unknown as IntakeWorkerOutcome;
      },
      async fail(jobId: string, token: string, body: unknown): Promise<IntakeWorkerOutcome> {
        const { reason } = parseInput(intakeFailRequestSchema, body);
        return failJob(await activeLease(jobId, token, true), token, reason);
      },
    },
    async sweepFiles(limit = 100): Promise<number> {
      const cutoff = iso(new Date(now().getTime() - INTAKE_FILE_RETENTION_MS));
      const due = await platform()((tx) => many<{ tenant_id: string; id: string; file_sha256: string }>(tx,
        `SELECT tenant_id, id, file_sha256 FROM document_intake_jobs
          WHERE finished_at <= $1 AND file_deleted_at IS NULL ORDER BY finished_at, id LIMIT $2`, [cutoff, limit]));
      for (const job of due) {
        await config.store.delete(intakeFilePath(job.tenant_id, job.id, job.file_sha256));
        await platform()((tx) => tx.query(
          "UPDATE document_intake_jobs SET file_deleted_at=$3 WHERE tenant_id=$1 AND id=$2",
          [job.tenant_id, job.id, iso(now())]));
      }
      return due.length;
    },
  };
}
export type DocumentIntakeSession = ReturnType<typeof createDocumentIntakeSession>;
