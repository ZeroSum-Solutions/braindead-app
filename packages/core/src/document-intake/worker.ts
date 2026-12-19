// DL-5, DL-8, DL-9: document-intake worker loop (claim, fetch PDF, extract under timeout, post result/fail).
import { ActionError, INTAKE_MAX_PAGES, type ClaimedIntakeJob, type IntakeWorkerOutcome } from "@zs/contracts";
import { withTimeout } from "../automation/worker-loop.js";
import { DoclingLimitError, type DoclingPort } from "./port.js";

export const INTAKE_PARSE_TIMEOUT_MS = 90_000;
export interface IntakeWorkerApi {
  claim(): Promise<ClaimedIntakeJob | null>;
  file(jobId: string, leaseToken: string): Promise<Uint8Array>;
  result(jobId: string, leaseToken: string, body: unknown): Promise<IntakeWorkerOutcome>;
  fail(
    jobId: string, leaseToken: string,
    body: { reason: "too_many_pages" | "timeout" | "invalid_result" | "worker_error" },
  ): Promise<IntakeWorkerOutcome>;
}
export interface IntakeWorkerRun { readonly job: ClaimedIntakeJob; readonly outcome: IntakeWorkerOutcome | null }
class ParseTimeout extends Error {}

export async function runDocumentIntakeWorker(
  { api, port, timeoutMs = INTAKE_PARSE_TIMEOUT_MS }: {
    readonly api: IntakeWorkerApi; readonly port: DoclingPort; readonly timeoutMs?: number;
  },
): Promise<IntakeWorkerRun | null> {
  const job = await api.claim();
  if (!job) return null;
  const fail = async (reason: "too_many_pages" | "timeout" | "worker_error"): Promise<IntakeWorkerRun> => {
    try { return { job, outcome: await api.fail(job.id, job.leaseToken, { reason }) }; }
    catch (error) { if (error instanceof ActionError) return { job, outcome: null }; throw error; }
  };
  let tables;
  try {
    const bytes = await api.file(job.id, job.leaseToken);
    tables = await withTimeout(timeoutMs, () => port.extract({
      tenantId: job.tenantId, jobId: job.id, fileSha256: job.fileSha256,
      bytes, maxPages: Math.min(job.maxPages, INTAKE_MAX_PAGES),
    }), () => { throw new ParseTimeout(); });
  } catch (error) {
    if (error instanceof ParseTimeout) return fail("timeout");
    if (error instanceof DoclingLimitError) return fail(error.reason);
    if (error instanceof ActionError) return { job, outcome: null };
    return fail("worker_error");
  }
  try { return { job, outcome: await api.result(job.id, job.leaseToken, tables) }; }
  catch (error) { return error instanceof ActionError ? { job, outcome: null } : fail("worker_error"); }
}
