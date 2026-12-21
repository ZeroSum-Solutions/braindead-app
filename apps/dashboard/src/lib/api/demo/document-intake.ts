/** Demo document intake (document-intake.md DL-11..DL-14): three seeded jobs (review, applied, failed). */
import * as C from "@zs/contracts";
import { demoError } from "../errors";
import type { WriteOptions } from "../types";
import * as S from "./shared";

export const DEMO_REVIEW_JOB_ID = "5a0e7c11-3b2d-4c68-8e1f-6d9a2b4c7e01";
export const DEMO_APPLIED_JOB_ID = "5a0e7c11-3b2d-4c68-8e1f-6d9a2b4c7e02";
export const DEMO_FAILED_JOB_ID = "5a0e7c11-3b2d-4c68-8e1f-6d9a2b4c7e03";
const DIGEST = "d".repeat(64);
const fields = (sku: string, title: string, description: string, priceMinor: number, attributes: Record<string, string> = {}) =>
  ({ sku, title, description, priceMinor, currency: "USD", attributes, active: true }) satisfies C.CatalogFields;
const row = (
  id: string, rowIndex: number, cells: string[], pageNo: number,
  partial: Partial<C.IntakeRow> & Pick<C.IntakeRow, "diffOp">,
): C.IntakeRow => ({
  id, rowIndex, cells, pageNo, sourceSnippet: cells.join(" | "), invalidReason: null, existingTargetId: null,
  existingRevision: null, proposed: null, current: null, changedFields: [],
  bbox: [0.09, 0.2 + rowIndex * 0.03, 0.9, 0.23 + rowIndex * 0.03],
  included: partial.diffOp === "insert" || partial.diffOp === "update", ...partial,
});

export function createDemoDocumentIntake(options: { clock?: S.DemoClock; latencyMs?: number } = {}) {
  const clock = S.clockOf(options.clock), wait = S.createWait(options.latencyMs ?? 0);
  const ago = (ms: number) => S.isoAt(clock.now(), -ms);
  const jobs = new Map<string, C.IntakeJobDetail>();
  const count = (rows: C.IntakeRow[], op: C.IntakeRow["diffOp"]) => rows.filter((r) => r.diffOp === op).length;
  const put = (job: Omit<C.IntakeJobDetail, "counts">) => jobs.set(job.id, C.intakeJobDetailSchema.parse({
    ...job,
    counts: { insert: count(job.rows, "insert"), update: count(job.rows, "update"),
      unchanged: count(job.rows, "unchanged"), invalid: count(job.rows, "invalid") },
  }));
  const shirt = fields("HR-1001", "Linen shirt", "Relaxed fit", 4500, { Color: "Sand" });
  const scarf = fields("HR-2002", "Wool scarf", "Hand finished", 4200, { Color: "Grey" });
  const tote = fields("HR-3003", "Canvas tote", "Everyday bag", 2800, { Color: "Natural" });
  const silk = fields("HR-4004", "Silk scarf", "Printed", 6000);
  const base = {
    targetKind: "catalog" as const, source: "upload", parserVersion: "demo-docling-1", failureReason: null, diffDigest: DIGEST,
  };
  put({
    ...base, id: DEMO_REVIEW_JOB_ID, filename: "halden-rowe-price-list.pdf", byteLength: 184_320, pageCount: 2,
    status: "review", createdAt: ago(S.HOUR_MS), finishedAt: null,
    rows: [
      row("6b1f8d22-4c3e-4d79-9f20-7e0b3c5d8f01", 1, ["HR-1001", "Linen shirt", "Relaxed fit", "$45.00", "Sand"], 1,
        { diffOp: "insert", proposed: shirt }),
      row("6b1f8d22-4c3e-4d79-9f20-7e0b3c5d8f02", 2, ["HR-2002", "Wool scarf", "Hand finished", "$42.00", "Grey"], 1,
        { diffOp: "update", existingTargetId: "7c2a9e33-5d4f-4e8a-8031-8f1c4d6e9a02", existingRevision: 3,
          proposed: scarf, current: { ...scarf, priceMinor: 3850 }, changedFields: ["priceMinor"] }),
      row("6b1f8d22-4c3e-4d79-9f20-7e0b3c5d8f03", 3, ["HR-3003", "Canvas tote", "Everyday bag", "$28.00", "Natural"], 2,
        { diffOp: "unchanged", existingTargetId: "7c2a9e33-5d4f-4e8a-8031-8f1c4d6e9a03", existingRevision: 1,
          proposed: tote, current: tote }),
      row("6b1f8d22-4c3e-4d79-9f20-7e0b3c5d8f04", 4, ["", "Gift card", "Any amount", "$25.00", ""], 2,
        { diffOp: "invalid", invalidReason: "missing_key" }),
    ],
  });
  put({
    ...base, id: DEMO_APPLIED_JOB_ID, filename: "spring-additions.pdf", byteLength: 96_000, pageCount: 1,
    status: "applied", createdAt: ago(48 * S.HOUR_MS), finishedAt: ago(47 * S.HOUR_MS),
    rows: [row("6b1f8d22-4c3e-4d79-9f20-7e0b3c5d8f11", 1, ["HR-4004", "Silk scarf", "Printed", "$60.00", ""], 1,
      { diffOp: "insert", sourceSnippet: "HR-4004 | Silk scarf | Printed | $60.00", proposed: silk })],
  });
  put({
    ...base, id: DEMO_FAILED_JOB_ID, filename: "full-catalogue-2026.pdf", byteLength: 6_400_000, pageCount: null,
    status: "failed", failureReason: "too_many_pages", parserVersion: null, diffDigest: null,
    createdAt: ago(72 * S.HOUR_MS), finishedAt: ago(71 * S.HOUR_MS), rows: [],
  });
  const requireReview = (id: string) => {
    const j = S.findOwned(jobs, id); if (j.status !== "review") throw S.conflict("intake_not_in_review"); return j;
  };
  const approvals = new Map<string, { jobId: string; rowIds: string[]; digest: string }>();
  let seq = 0;
  return {
    listIntakeJobs: async () => {
      await wait(); return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ rows: _r, ...j }) => j);
    },
    getIntakeJob: async (id: string) => { await wait(); return S.clone(S.findOwned(jobs, id)); },
    async proposeIntakeApply(id: string, input: C.IntakeApplyRequest, _opts?: WriteOptions) {
      await wait();
      const job = requireReview(id);
      if (job.diffDigest !== input.diffDigest) throw S.conflict("intake_changed");
      const ids = [...new Set(input.includedRowIds)].sort();
      for (const rowId of ids) {
        const found = job.rows.find((r) => r.id === rowId);
        if (!found || (found.diffOp !== "insert" && found.diffOp !== "update")) throw demoError("ValidationFailed");
      }
      const approvalId = `8d3b0f44-6e5a-4f9b-9142-9a2d5e7f0b${String(++seq).padStart(2, "0")}`;
      approvals.set(approvalId, { jobId: id, rowIds: ids, digest: input.diffDigest });
      return { approvalId };
    },
    async approveIntakeApply(approvalId: string, _opts?: WriteOptions) {
      await wait();
      const approval = S.findOwned(approvals, approvalId), job = requireReview(approval.jobId);
      approvals.delete(approvalId);
      jobs.set(job.id, {
        ...job, status: "applied", finishedAt: clock.now().toISOString(),
        rows: job.rows.map((r) => ({ ...r, included: approval.rowIds.includes(r.id) })),
      });
    },
    async discardIntakeJob(id: string, _opts?: WriteOptions) {
      await wait();
      jobs.set(id, { ...requireReview(id), status: "discarded", finishedAt: clock.now().toISOString() });
    },
  };
}
