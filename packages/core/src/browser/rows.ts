// Browser task reads and row mapping (BT-3, BT-9, BT-12).
import {
  BROWSER_LIMITS,
  type BrowserArtifact, type BrowserRun, type BrowserRunDetail, type BrowserRunEvent,
  type BrowserStatus, type BrowserStopReason, type BrowserTarget,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readGlobalKilled } from "../agents/controls.js";
import { companyFigures } from "../agents/cost.js";
import { DAY_MS, iso, qOne, qRows } from "../agents/shared.js";

export interface RunRow {
  tenant_id: string; id: string; target_id: string; task_kind: BrowserRun["taskKind"]; status: BrowserRun["status"];
  stop_reason: BrowserStopReason | null; requested_by: string; requested_at: Date; started_at: Date | null;
  finished_at: Date | null; params: { month?: string }; max_steps: number; deadline_ms: number;
  max_cost_micros: string | number; steps: number; cost_micros: string | number; steps_inflight: number;
  reserved_cost_micros: string | number; attempt: number; lease_hash: string | null; lease_until: Date | null;
  artifact_count?: string | number;
}
export const RUN_COLUMNS = `tenant_id, id, target_id, task_kind, status, stop_reason, requested_by, requested_at, started_at,
  finished_at, params, max_steps, deadline_ms, max_cost_micros, steps, cost_micros, steps_inflight, reserved_cost_micros,
  attempt, lease_hash, lease_until`;

export const mapRun = (r: RunRow): BrowserRun => ({
  id: r.id, targetId: r.target_id, taskKind: r.task_kind, status: r.status, stopReason: r.stop_reason,
  requestedBy: r.requested_by, requestedAt: r.requested_at.toISOString(), startedAt: iso(r.started_at),
  finishedAt: iso(r.finished_at), month: r.params.month ?? "2026-01", maxSteps: r.max_steps, deadlineMs: r.deadline_ms,
  maxCostMicros: Number(r.max_cost_micros), steps: r.steps, costMicros: Number(r.cost_micros), attempt: r.attempt,
  artifactCount: Number(r.artifact_count ?? 0),
});

interface TargetRow {
  id: string; name: string; task_kind: BrowserTarget["taskKind"]; allowed_origins: string[]; allowed_paths: string[];
  asset_paths: string[]; sign_in_path: string | null; enabled: boolean; attested_by: string | null; attested_at: Date | null;
  revision: number; updated_at: Date; has_credentials: boolean;
}
const TARGET_SELECT = `SELECT t.id, t.name, t.task_kind, t.allowed_origins, t.allowed_paths, t.asset_paths, t.sign_in_path,
  t.enabled, t.attested_by, t.attested_at, t.revision, t.updated_at,
  EXISTS(SELECT 1 FROM browser_credentials c WHERE c.tenant_id=t.tenant_id AND c.target_id=t.id) AS has_credentials
  FROM browser_targets t`;
const mapTarget = (r: TargetRow): BrowserTarget => ({
  id: r.id, name: r.name, taskKind: r.task_kind, allowedOrigins: r.allowed_origins, allowedPaths: r.allowed_paths,
  assetPaths: r.asset_paths, signInPath: r.sign_in_path, enabled: r.enabled, attestedBy: r.attested_by,
  attestedAt: iso(r.attested_at), revision: r.revision, updatedAt: r.updated_at.toISOString(), hasCredentials: r.has_credentials,
});
export const getTarget = async (tx: Transaction, tenantId: string, id: string) => {
  const r = await qOne<TargetRow>(tx, `${TARGET_SELECT} WHERE t.tenant_id=$1 AND t.id=$2`, [tenantId, id]);
  return r ? mapTarget(r) : null;
};

export interface SettingsRow {
  enabled: boolean; max_runs_per_day: number; max_cost_micros_per_day: string | number;
  killed_at: Date | null; killed_by: string | null; kill_note: string | null; revision: number; updated_at: Date;
}
const DEFAULT_SETTINGS = Object.freeze({
  enabled: false, maxRunsPerDay: BROWSER_LIMITS.maxRunsPerDayDefault, maxCostMicrosPerDay: BROWSER_LIMITS.maxCostMicrosPerDayDefault,
});
export const loadSettings = async (tx: Transaction, tenantId: string, lock: boolean) =>
  (await qOne<SettingsRow>(tx, `SELECT enabled, max_runs_per_day, max_cost_micros_per_day, killed_at, killed_by,
    kill_note, revision, updated_at FROM browser_task_settings WHERE tenant_id=$1${lock ? " FOR UPDATE" : ""}`, [tenantId])) ?? null;

export async function dayFigures(tx: Transaction, tenantId: string, now: Date) {
  const r = (await qOne<{ runs: string; cost: string; reserved: string }>(tx,
    `SELECT (SELECT count(*) FROM browser_runs WHERE tenant_id=$1 AND requested_at > $2)::text AS runs,
            (SELECT coalesce(sum(cost_micros), 0) FROM browser_run_events WHERE tenant_id=$1 AND created_at > $2)::text AS cost,
            (SELECT coalesce(sum(reserved_cost_micros), 0) FROM browser_runs WHERE tenant_id=$1 AND status IN ('queued','running'))::text AS reserved`,
    [tenantId, new Date(now.getTime() - DAY_MS)]))!;
  return { runs: Number(r.runs), costMicros: Number(r.cost), reservedMicros: Number(r.reserved) };
}

export interface BlockFigures {
  readonly runs: number; readonly costMicros: number; readonly reservedMicros: number;
  /** What the next step would reserve: with less than that left, a run could not take one. */
  readonly stepMicros: number;
  readonly company: { readonly spentMicros: number; readonly capMicros: number };
}
export const blockFigures = async (tx: Transaction, tenantId: string, now: Date, stepMicros: number): Promise<BlockFigures> =>
  ({ ...await dayFigures(tx, tenantId, now), stepMicros, company: await companyFigures(tx, tenantId, now) });
/** The switches alone when no figures are given, else the browser's own caps and then the company budget (G-22). */
export const browserBlockReason = (
  settings: SettingsRow | null, globalKilled: boolean, figures?: BlockFigures,
): BrowserStatus["blockedBy"] => {
  const maxRuns = settings?.max_runs_per_day ?? DEFAULT_SETTINGS.maxRunsPerDay;
  const maxCost = Number(settings?.max_cost_micros_per_day ?? DEFAULT_SETTINGS.maxCostMicrosPerDay);
  return globalKilled ? "global_killed" : !settings?.enabled ? "disabled" : settings.killed_at ? "tenant_killed"
    : !figures ? null : figures.runs >= maxRuns ? "daily_cap"
    : figures.costMicros + figures.reservedMicros + figures.stepMicros > maxCost ? "cost_cap"
    : figures.company.spentMicros + figures.stepMicros > figures.company.capMicros ? "company_budget" : null;
};

export async function browserStatus(tx: Transaction, tenantId: string, now: Date, stepMicros: number): Promise<BrowserStatus> {
  const settings = await loadSettings(tx, tenantId, false), globalKilled = await readGlobalKilled(tx, false);
  const figures = await blockFigures(tx, tenantId, now, stepMicros);
  const targets = (await qRows<TargetRow>(tx, `${TARGET_SELECT} WHERE t.tenant_id=$1 ORDER BY t.name, t.id`, [tenantId])).map(mapTarget);
  return {
    settings: { enabled: settings?.enabled ?? false, maxRunsPerDay: settings?.max_runs_per_day ?? DEFAULT_SETTINGS.maxRunsPerDay,
      maxCostMicrosPerDay: Number(settings?.max_cost_micros_per_day ?? DEFAULT_SETTINGS.maxCostMicrosPerDay) },
    revision: settings?.revision ?? 0, updatedAt: iso(settings?.updated_at ?? null),
    killed: settings?.killed_at ? { at: settings.killed_at.toISOString(), by: settings.killed_by!, note: settings.kill_note } : null,
    globalKilled, blockedBy: browserBlockReason(settings, globalKilled, figures),
    runsToday: figures.runs, costTodayMicros: figures.costMicros, targets,
  };
}
const RUN_WITH_COUNT = `SELECT ${RUN_COLUMNS.split(",").map((c) => `r.${c.trim()}`).join(", ")},
  (SELECT count(*) FROM browser_run_artifacts a WHERE a.tenant_id=r.tenant_id AND a.run_id=r.id AND a.kind='invoice_pdf') AS artifact_count
  FROM browser_runs r`;
export const listBrowserRuns = async (tx: Transaction, tid: string, limit = 20) =>
  (await qRows<RunRow>(tx, `${RUN_WITH_COUNT} WHERE r.tenant_id=$1 ORDER BY r.requested_at DESC, r.id LIMIT $2`, [tid, limit])).map(mapRun);
export const getBrowserRun = async (tx: Transaction, tid: string, runId: string) => {
  const r = await qOne<RunRow>(tx, `${RUN_WITH_COUNT} WHERE r.tenant_id=$1 AND r.id=$2`, [tid, runId]);
  return r ? mapRun(r) : null;
};
export async function getBrowserRunDetail(tx: Transaction, tid: string, runId: string): Promise<BrowserRunDetail | null> {
  const run = await getBrowserRun(tx, tid, runId);
  if (!run) return null;
  const events = (await qRows<{
    seq: number; origin: string | null; path: string | null; action: BrowserRunEvent["action"]; screenshot_ref: string | null;
    model: string | null; input_tokens: number; output_tokens: number; cost_micros: string | number; created_at: Date;
  }>(tx, `SELECT seq, origin, path, action, screenshot_ref, model, input_tokens, output_tokens, cost_micros, created_at
    FROM browser_run_events WHERE tenant_id=$1 AND run_id=$2 ORDER BY seq`, [tid, runId])).map((r): BrowserRunEvent => ({
    seq: r.seq, origin: r.origin, path: r.path, action: r.action, screenshotRef: r.screenshot_ref, model: r.model,
    inputTokens: r.input_tokens, outputTokens: r.output_tokens, costMicros: Number(r.cost_micros), createdAt: r.created_at.toISOString(),
  }));
  const artifacts = (await qRows<{ id: string; kind: BrowserArtifact["kind"]; name: string; bytes: number; sha256: string; created_at: Date }>(
    tx, `SELECT id, kind, name, bytes, sha256, created_at FROM browser_run_artifacts WHERE tenant_id=$1 AND run_id=$2
      ORDER BY created_at, name, id`, [tid, runId])).map((r): BrowserArtifact => ({
    id: r.id, kind: r.kind, name: r.name, bytes: r.bytes, sha256: r.sha256, createdAt: r.created_at.toISOString(),
  }));
  return { run, events, artifacts };
}
export const getArtifactKey = async (tx: Transaction, tid: string, runId: string, artifactId: string) => {
  const r = await qOne<{ storage_key: string; name: string; kind: BrowserArtifact["kind"] }>(tx,
    "SELECT storage_key, name, kind FROM browser_run_artifacts WHERE tenant_id=$1 AND run_id=$2 AND id=$3", [tid, runId, artifactId]);
  return r ? { key: r.storage_key, name: r.name, kind: r.kind } : null;
};
