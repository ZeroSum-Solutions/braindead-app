import { z } from "zod";
import {
  cmdSchema, idSchema, int, intRange, isPostgresText, listResponseSchema, obj, postgresText, sha256Schema, storedInstantSchema, str,
} from "./primitives.js";

/** Document intake (document-intake.md DL-1..DL-16): Docling jobs, diff and approval-bound apply. */
export const [
  CATALOG_INTAKE_UPLOAD_ACTION, CATALOG_INTAKE_APPLY_ACTION, CATALOG_INTAKE_DISCARD_ACTION,
  CATALOG_INTAKE_RESULT_ACTION, CATALOG_INTAKE_FAIL_ACTION,
] = [
  "catalog.intake.upload", "catalog.intake.apply", "catalog.intake.discard",
  "catalog.intake.result", "catalog.intake.fail",
] as const;
export const DOCUMENT_INTAKE_JOB_TARGET = "document_intake_job";
export const DOCUMENT_INTAKE_KEY_PREFIX = "document-intake:";
export const [
  INTAKE_MAX_BYTES, INTAKE_MAX_PAGES, INTAKE_MAX_ROWS, INTAKE_MAX_CELL, INTAKE_MAX_SNIPPET,
  INTAKE_MAX_COLUMNS, INTAKE_MAX_TABLES, INTAKE_MAX_ATTEMPTS, INTAKE_LEASE_MS, INTAKE_FILE_RETENTION_MS,
] = [20 * 1024 * 1024, 50, 5000, 2000, 500, 50, 200, 3, 10 * 60 * 1000, 30 * 24 * 60 * 60 * 1000] as const;
export const CATALOG_MAX_ATTRIBUTES = 30;
export const CATALOG_MAX_PRICE_MINOR = 1_000_000_000_000;
export const DOCUMENT_INTAKE_WORKER_PREFIX = "/v1/workers/document-intake";
export const INTAKE_LEASE_HEADER = "X-Lease-Token";
export const DOCUMENT_INTAKE_UPLOAD_PATH = "/v1/document-intake/uploads";
export const INTAKE_FILENAME_HEADER = "X-Filename";
export const DOCUMENT_INTAKE_APPLY_PATH = /^\/v1\/document-intake\/jobs\/[A-Za-z0-9_-]+\/apply$/;
export const INTAKE_APPLY_BODY_LIMIT = 256 * 1024;

export const intakeTargetKindSchema = z.enum(["catalog", "knowledge"]);
export const documentIntakeStatusSchema = z.enum(["queued", "claimed", "review", "applied", "discarded", "failed"]);
export const intakeDiffOpSchema = z.enum(["insert", "update", "unchanged", "invalid"]);
export const intakeFailureReasonSchema = z.enum(["too_many_pages", "timeout", "invalid_result", "worker_error"]);
export const intakeInvalidReasonSchema = z.enum([
  "missing_key", "missing_title", "bad_price", "bad_currency", "duplicate_key", "field_too_long",
]);

const stripControls = (v: string) => v.replace(/[\t\n\r\v\f]+/g, " ").replace(/\p{Cc}/gu, "");
const intakeText = (max: number) => postgresText(0, max).transform(stripControls);
const fraction = z.number().min(0).max(1);
export const bboxSchema = z.tuple([fraction, fraction, fraction, fraction])
  .refine(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0, "A box has positive width and height");
export const doclingRowSchema = obj({
  cells: z.array(intakeText(INTAKE_MAX_CELL)).max(INTAKE_MAX_COLUMNS),
  pageNo: intRange(1, 100_000), bbox: bboxSchema, snippet: intakeText(INTAKE_MAX_SNIPPET),
});
export const doclingTableSchema = obj({
  headers: z.array(intakeText(INTAKE_MAX_CELL)).max(INTAKE_MAX_COLUMNS), rows: z.array(doclingRowSchema).max(INTAKE_MAX_ROWS),
});
export const doclingResultSchema = obj({
  pageCount: intRange(1, 100_000), parserVersion: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+\-]{0,99}$/, "Not a parser version"),
  tables: z.array(doclingTableSchema).max(INTAKE_MAX_TABLES),
}).superRefine((result, ctx) => {
  if (result.tables.reduce((n, t) => n + t.rows.length, 0) > INTAKE_MAX_ROWS)
    ctx.addIssue({ code: "custom", path: ["tables"], message: "A result holds at most 5000 rows" });
  result.tables.forEach((table, t) => table.rows.forEach((row, r) => {
    if (row.pageNo > result.pageCount)
      ctx.addIssue({ code: "custom", path: ["tables", t, "rows", r, "pageNo"], message: "A row's page is inside the document" });
  }));
});
export type DoclingResult = z.infer<typeof doclingResultSchema>;

export const catalogAttributesSchema = z.record(str(1, 60), z.string().max(500))
  .refine((a) => Object.keys(a).length <= CATALOG_MAX_ATTRIBUTES, "At most 30 attributes");
export const catalogFieldsSchema = obj({
  sku: str(1, 64), title: str(1, 300), description: z.string().max(INTAKE_MAX_CELL),
  priceMinor: intRange(0, CATALOG_MAX_PRICE_MINOR), currency: z.string().regex(/^[A-Z]{3}$/),
  attributes: catalogAttributesSchema, active: z.boolean(),
});
export type CatalogFields = z.infer<typeof catalogFieldsSchema>;
export const CATALOG_FIELD_NAMES = ["title", "description", "priceMinor", "currency", "attributes", "active"] as const;

export const filenameSchema = str(1, 200).refine(isPostgresText, "Text is not valid in Postgres")
  .refine((n) => !/\p{Cc}/u.test(n), "A filename has no control characters")
  .refine((n) => n.trim().length > 0, "A filename has visible characters");
export const fileSha256Schema = sha256Schema.describe("SHA-256 digest");
const jobCmd = <A extends string, P extends z.ZodType>(a: A, p: P) => cmdSchema(a, DOCUMENT_INTAKE_JOB_TARGET, p);
export const intakeUploadPayloadSchema = obj({
  jobId: idSchema, targetKind: z.literal("catalog"), source: z.literal("upload"),
  filename: filenameSchema, fileSha256: fileSha256Schema, byteLength: intRange(5, INTAKE_MAX_BYTES),
});
export const intakeUploadCommandSchema = jobCmd(CATALOG_INTAKE_UPLOAD_ACTION, intakeUploadPayloadSchema);
export const intakeUploadResultSchema = obj({ jobId: idSchema, status: z.literal("queued") });
export const claimedIntakeJobSchema = obj({
  id: idSchema, tenantId: idSchema, attempt: intRange(1, INTAKE_MAX_ATTEMPTS), fileSha256: fileSha256Schema,
  byteLength: int, maxPages: int, leaseToken: idSchema, leaseExpiresAt: storedInstantSchema, filePath: z.string(),
});
export const intakeClaimResponseSchema = obj({ job: claimedIntakeJobSchema.nullable() });
export const intakeFailRequestSchema = obj({ reason: intakeFailureReasonSchema });
const workerLease = { jobId: idSchema, attempt: intRange(1, INTAKE_MAX_ATTEMPTS), leaseToken: idSchema };
export const intakeResultPayloadSchema = obj({
  ...workerLease, resultDigest: fileSha256Schema, pageCount: intRange(1, INTAKE_MAX_PAGES),
  parserVersion: doclingResultSchema.shape.parserVersion,
});
export const intakeResultCommandSchema = jobCmd(CATALOG_INTAKE_RESULT_ACTION, intakeResultPayloadSchema);
export const intakeFailPayloadSchema = obj({ ...workerLease, reason: intakeFailureReasonSchema });
export const intakeFailCommandSchema = jobCmd(CATALOG_INTAKE_FAIL_ACTION, intakeFailPayloadSchema);
export const intakeCountsSchema = obj({ insert: int, update: int, unchanged: int, invalid: int });
export const intakeWorkerOutcomeSchema = obj({
  jobId: idSchema, status: z.enum(["review", "failed"]), failureReason: intakeFailureReasonSchema.nullable(),
  diffDigest: fileSha256Schema.nullable(), counts: intakeCountsSchema.nullable(),
});
const sortedUniqueIds = (ids: readonly string[]) => ids.every((id, i) => i === 0 || ids[i - 1]! < id);
export const intakeApplyPayloadSchema = obj({
  jobId: idSchema,
  includedRowIds: z.array(idSchema).min(1).max(INTAKE_MAX_ROWS).refine(sortedUniqueIds, "includedRowIds are sorted and unique"),
  diffDigest: fileSha256Schema,
});
export const intakeApplyCommandSchema = jobCmd(CATALOG_INTAKE_APPLY_ACTION, intakeApplyPayloadSchema);
export const intakeApplyResultSchema = obj({ jobId: idSchema, status: z.literal("applied"), inserted: int, updated: int });
export const intakeDiscardPayloadSchema = obj({ jobId: idSchema });
export const intakeDiscardCommandSchema = jobCmd(CATALOG_INTAKE_DISCARD_ACTION, intakeDiscardPayloadSchema);
export const intakeDiscardResultSchema = obj({ jobId: idSchema, status: z.literal("discarded") });
export const intakeApplyRequestSchema = obj({
  diffDigest: fileSha256Schema, includedRowIds: z.array(idSchema).min(1).max(INTAKE_MAX_ROWS),
});
export const intakeRowSchema = obj({
  id: idSchema, rowIndex: int, diffOp: intakeDiffOpSchema, invalidReason: intakeInvalidReasonSchema.nullable(),
  existingTargetId: idSchema.nullable(), existingRevision: int.nullable(), proposed: catalogFieldsSchema.nullable(),
  current: catalogFieldsSchema.nullable(), changedFields: z.array(z.string()), cells: z.array(z.string()),
  pageNo: int, bbox: bboxSchema, sourceSnippet: z.string(), included: z.boolean(),
});
export type IntakeRow = z.infer<typeof intakeRowSchema>;
export const intakeJobSchema = obj({
  id: idSchema, targetKind: intakeTargetKindSchema, source: z.string(), filename: z.string(), byteLength: int,
  pageCount: int.nullable(), status: documentIntakeStatusSchema, failureReason: intakeFailureReasonSchema.nullable(),
  parserVersion: z.string().nullable(), diffDigest: fileSha256Schema.nullable(), counts: intakeCountsSchema,
  createdAt: storedInstantSchema, finishedAt: storedInstantSchema.nullable(),
});
export type IntakeJob = z.infer<typeof intakeJobSchema>;
export const intakeJobListSchema = listResponseSchema(intakeJobSchema);
export const intakeJobDetailSchema = intakeJobSchema.extend({ rows: z.array(intakeRowSchema) });
export type IntakeJobDetail = z.infer<typeof intakeJobDetailSchema>;
export const listIntakeJobsQuerySchema = obj({ limit: z.coerce.number().int().min(1).max(100).default(50) });
export type Bbox = z.infer<typeof bboxSchema>; export type CatalogFieldName = (typeof CATALOG_FIELD_NAMES)[number];
export type ClaimedIntakeJob = z.infer<typeof claimedIntakeJobSchema>; export type DoclingRow = z.infer<typeof doclingRowSchema>;
export type IntakeApplyRequest = z.infer<typeof intakeApplyRequestSchema>; export type IntakeDiffOp = z.infer<typeof intakeDiffOpSchema>;
export type IntakeDiscardResult = z.infer<typeof intakeDiscardResultSchema>;
export type IntakeInvalidReason = z.infer<typeof intakeInvalidReasonSchema>;
export type IntakeJobList = z.infer<typeof intakeJobListSchema>;
export type IntakeUploadResult = z.infer<typeof intakeUploadResultSchema>;
export type IntakeWorkerOutcome = z.infer<typeof intakeWorkerOutcomeSchema>;
