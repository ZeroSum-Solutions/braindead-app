// Cron failure alerts: one row per job in `cron_alerts` (clock_timestamp() ordering).
import { asService, type Transaction } from "@zs/db";
import type { Pool } from "pg";
import { createOpsAlertMailer, type CronAlertNotifier } from "./cron-alert-mail.js";

export type ServiceRun = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
export interface CronRun { readonly startedAt: Date; readonly startedMonotonicMs: number }
export interface CronAlerts {
  failed(job: string, error: unknown, run?: CronRun): Promise<void>;
  succeeded(job: string, run?: CronRun): Promise<void>;
  notifyOpen(job: string, run?: CronRun): Promise<void>;
}
const MAX_ERROR_LENGTH = 500, MIN_SEND_MS = 400;
export const safeCall = (fn: () => void) => { try { fn(); } catch { /* last resort */ } };
export const ALERT_CAP_MS = 3_000, FUNCTION_MS = 30_000, ANSWER_RESERVE_MS = 1_500;
export const startCronRun = (clock: { now(): Date }): CronRun => ({ startedAt: clock.now(), startedMonotonicMs: performance.now() });
export const cronMsLeft = (run: CronRun, now = performance.now()) => FUNCTION_MS - ANSWER_RESERVE_MS - (now - run.startedMonotonicMs);

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>"],
  [/\beyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]{2,}){1,2}/g, "<jwt>"],
  [/\bBearer\s+\S+/gi, "Bearer <secret>"],
  [/\b(?:sk|rk|pk|whsec|ghp|re|shpat|shpca|shpss|sb_secret|sb_publishable)_[A-Za-z0-9_-]{8,}/g, "<secret>"],
  [/\b(?:sk|csk)-[A-Za-z0-9_-]{8,}/g, "<secret>"],
  [new RegExp(
    "\\b((?:[a-z0-9]+[_-])*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|key)(?:[_-][a-z0-9]+)*)"
    + "(?:\\s*=\\s*|\\s*:\\s*(?!(?:must|is|are|invalid|required|expected|too|should|cannot|not|needs|has|missing)\\b))"
    + "(\"[^\"]*\"|'[^']*'|[^\\s,;&]+)", "gi"), "$1=<secret>"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "<email>"],
];

/** Redacted class + message (never stack), capped at 500 chars; never throws. */
export function describeCronError(error: unknown): string {
  let text = "";
  try { text = error instanceof Error ? `${error.name}: ${error.message}` : String(error); } catch { text = "unreadable error"; }
  try { for (const [re, rep] of REDACTIONS) text = text.replace(re, rep); text = text.replace(/\s+/g, " ").trim(); } catch { text = ""; }
  return (text === "" ? "unknown error" : text).slice(0, MAX_ERROR_LENGTH);
}

export async function withTimeout<T>(ms: number, work: Promise<T>, label = "alert work timed out", onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { onTimeout?.(); reject(new Error(label)); }, Math.max(1, Math.floor(ms)));
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export const boundedService = <T>(
  service: ServiceRun, ms: number, work: (tx: Transaction) => Promise<T>, label = "alert work timed out", onTimeout?: () => void,
): Promise<T> => withTimeout(ms, service(async (tx) => {
  await tx.query(`SET LOCAL statement_timeout = ${Math.max(100, Math.floor(ms) - 100)}`);
  return work(tx);
}), label, onTimeout);

interface AlertRow { opened_at: string; failure_count: number; last_error?: string; notified?: boolean }

export function createCronAlerts(deps: {
  readonly service: ServiceRun; readonly clock: { now(): Date }; readonly report?: (message: string, error: unknown) => void;
  readonly notify?: CronAlertNotifier; readonly onPersisted?: () => void; readonly monotonicMs?: () => number; readonly capMs?: number;
}): CronAlerts {
  const monotonic = deps.monotonicMs ?? (() => performance.now()), capMs = deps.capMs ?? ALERT_CAP_MS;
  const report = (msg: string, err: unknown) => safeCall(() => (deps.report ?? ((m, e) => console.error(m, e)))(msg, err));
  const bounded = <T>(ms: number, work: (tx: Transaction) => Promise<T>) => boundedService(deps.service, ms, work);
  const runGuarded = async (
    job: string, run: CronRun | undefined, errLabel: string, work: (total: number, began: number) => Promise<void>, onShort?: () => void,
  ) => {
    try {
      const began = monotonic(), total = run ? Math.min(capMs, cronMsLeft(run, began)) : capMs;
      if (total < 200) return onShort?.();
      await work(total, began);
    } catch (problem) { report(`Cron alert for ${job} ${errLabel}`, problem); }
  };
  async function sendAndMark(job: string, row: AlertRow, errorText: string, total: number, began: number) {
    const sendMs = deps.notify ? total - (monotonic() - began) : 0;
    if (!deps.notify || sendMs < MIN_SEND_MS) return;
    const sent = await deps.notify({ job, openedAt: row.opened_at, failureCount: row.failure_count, error: errorText }, { timeoutMs: sendMs });
    const markMs = total - (monotonic() - began);
    if (sent && markMs >= 200) await bounded(markMs, (tx) => tx.query(
      "UPDATE cron_alerts SET notified_at = clock_timestamp() WHERE job = $1 AND opened_at = $2::timestamptz AND notified_at IS NULL",
      [job, row.opened_at]));
  }
  return {
    failed: (job, error, run) => runGuarded(job, run, "not recorded", async (total, began) => {
      const text = describeCronError(error);
      const row = (await bounded(total, (tx) => tx.query<AlertRow>(
        `INSERT INTO cron_alerts (job, opened_at, last_failed_at, failure_count, last_error, notified_at)
         VALUES ($1, clock_timestamp(), clock_timestamp(), 1, $2, NULL)
         ON CONFLICT (job) DO UPDATE SET
           opened_at = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.opened_at ELSE EXCLUDED.opened_at END,
           failure_count = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.failure_count + 1 ELSE 1 END,
           notified_at = CASE WHEN cron_alerts.resolved_at IS NULL THEN cron_alerts.notified_at ELSE NULL END,
           last_error = CASE WHEN EXCLUDED.last_failed_at >= cron_alerts.last_failed_at THEN EXCLUDED.last_error ELSE cron_alerts.last_error END,
           last_failed_at = GREATEST(cron_alerts.last_failed_at, EXCLUDED.last_failed_at), resolved_at = NULL
         RETURNING opened_at::text AS opened_at, failure_count, notified_at IS NOT NULL AS notified`, [job, text]))).rows[0];
      if (row) safeCall(() => deps.onPersisted?.());
      if (row && !row.notified) await sendAndMark(job, row, text, total, began);
    }, () => report(`Cron alert for ${job} not recorded`, "no time left in the function")),
    notifyOpen: (job, run) => runGuarded(job, run, "not mailed", async (total, began) => {
      if (!deps.notify) return;
      const row = (await bounded(total, (tx) => tx.query<AlertRow>(
        "SELECT opened_at::text AS opened_at, failure_count, last_error FROM cron_alerts "
        + "WHERE job = $1 AND resolved_at IS NULL AND notified_at IS NULL", [job]))).rows[0];
      if (row) await sendAndMark(job, row, row.last_error ?? "", total, began);
    }),
    succeeded: (job, run) => runGuarded(job, run, "not cleared", async (total) => {
      await bounded(total, (tx) => tx.query(
        "UPDATE cron_alerts SET resolved_at = clock_timestamp() WHERE job = $1 AND resolved_at IS NULL AND last_failed_at <= $2::timestamptz",
        [job, (run?.startedAt ?? deps.clock.now()).toISOString()]));
    }),
  };
}

export const createCronAlertsOnPool = (pool: Pool, clock: { now(): Date }, source: Readonly<Record<string, string | undefined>>): CronAlerts =>
  createCronAlerts({ service: (work) => asService(pool, work), clock, notify: createOpsAlertMailer({ env: source }) });

export const listOpenCronAlerts = async (service: ServiceRun) =>
  (await service((tx) => tx.query<{ job: string; opened_at: Date; last_failed_at: Date; failure_count: number; last_error: string }>(
    "SELECT job, opened_at, last_failed_at, failure_count, last_error FROM cron_alerts WHERE resolved_at IS NULL ORDER BY last_failed_at DESC")))
    .rows.map((r) => ({
      job: r.job, openedAt: r.opened_at.toISOString(), lastFailedAt: r.last_failed_at.toISOString(),
      failureCount: r.failure_count, lastError: r.last_error,
    }));
