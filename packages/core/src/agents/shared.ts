// Shared helpers for agents, templates, and browser (leaf module: no cycles).
import {
  Conflict, TenantDenied, ValidationFailed,
  type ActionCommand, type ActionResult, type AgentKind, type JsonValue, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { isUniqueErr } from "../automation/worker-loop.js";
import { DAY_MS, isoDate, offsetAt } from "../booking/time-zone.js";
import { qFirst } from "../common.js";
import { tenantVisible } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { abortable, type TextModelResult } from "./model.js";

export { DAY_MS };
export { qAll as qRows, qFirst as qOne } from "../common.js";
export { isUniqueErr as isUnique } from "../automation/worker-loop.js";
export const HOUR_MS = 3_600_000;
export const iso = (v: Date | null) => v?.toISOString() ?? null;
export const staleRevision = (currentRevision: number, msg = "The agent settings changed") =>
  new Conflict(msg, { reason: "stale_revision", currentRevision });
export const countSince = async (tx: Transaction, sql: string, p: readonly unknown[]) =>
  Number((await qFirst<{ n: string }>(tx, sql, p))!.n);

const checkType = (t: Target, type: Target["type"], err?: string) => {
  if (t.type === type) return true;
  if (err) throw new ValidationFailed(err);
  return false;
};
const targetOf = (t: Target, type: Target["type"]): Target => ({ tenantId: t.tenantId, type, id: t.id });
type ExistsFn = (tx: Transaction, tenantId: string, id: string) => Promise<unknown>;
export const resolveOfType = (type: Target["type"], err?: string) => async (tx: Transaction, t: Target) =>
  checkType(t, type, err) && (await tenantVisible(tx, t.tenantId)) ? targetOf(t, type) : null;
export const resolveSettings = async (tx: Transaction, t: Target, type: Target["type"], err?: string) =>
  checkType(t, type, err) && t.id === t.tenantId && (await tenantVisible(tx, t.tenantId)) ? targetOf(t, type) : null;
export async function resolveNew(tx: Transaction, t: Target, type: Target["type"], err: string, exists: ExistsFn, msg: string) {
  checkType(t, type, err);
  if (!(await tenantVisible(tx, t.tenantId))) return null;
  if (await exists(tx, t.tenantId, t.id)) throw new Conflict(msg, { reason: "id_in_use" });
  return targetOf(t, type);
}
export async function resolveRun(tx: Transaction, t: Target, exists: ExistsFn, conflictMsg?: string) {
  if (conflictMsg) return resolveNew(tx, t, "agent_run", "Agent run actions require an agent_run target", exists, conflictMsg);
  checkType(t, "agent_run", "Agent run actions require an agent_run target");
  return (await exists(tx, t.tenantId, t.id)) ? targetOf(t, "agent_run") : null;
}
export const resolveNewDecision = (tx: Transaction, t: Target, type: "agent_followup" | "agent_decision", exists: ExistsFn) =>
  resolveNew(tx, t, type, `Agent decisions require an ${type} target`, exists, "The decision ID is already in use");

/** G-7/G-16: lock the run row FOR UPDATE, verify kind, open status, and decision limit. */
export async function requireOpenRun(
  tx: Transaction, tid: string, runId: string, agent: AgentKind, table: "agent_followups" | "agent_decisions",
) {
  const r = await qFirst<{ status: string; max_decisions: number; agent: string }>(tx,
    "SELECT status, max_decisions, agent FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tid, runId]);
  if (!r || r.agent !== agent) throw new TenantDenied();
  if (r.status !== "running") throw new Conflict("The run is closed", { reason: "run_closed" });
  const n = (await qFirst<{ n: number }>(tx, `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1 AND run_id=$2`,
    [tid, runId]))!.n;
  if (n >= r.max_decisions) throw new Conflict("The run has decided its limit", { reason: "run_limit" });
}
export const recordSkip = async <T>(
  tx: Transaction, sql: string, p: readonly unknown[], load: (tx: Transaction) => Promise<T>,
  type: string, payload: Record<string, JsonValue>,
) => (await tx.query(sql, [...p]), { result: (await load(tx))!, event: { type, payload } });
export const agentCommand = (
  tid: string, actionType: string, key: string, type: Target["type"], id: string, payload: Record<string, unknown>,
): ActionCommand => ({
  actionType, idempotencyKey: key, payload: payload as ActionCommand["payload"],
  target: { tenantId: tid, type, id }, approvalReference: { tenantId: tid, id: derivedId(tid, key, "approval") },
});
/** More tokens than any model takes or writes: a count above this is a broken answer, and the database could not store it. */
const MAX_USAGE_TOKENS = 10_000_000;
const validCount = (n: number) => Number.isInteger(n) && n >= 0 && n <= MAX_USAGE_TOKENS;
export const validUsage = ({ usage: u }: TextModelResult) => validCount(u.inputTokens) && validCount(u.outputTokens);
export async function warnCost(
  dispatch: (c: ActionCommand) => Promise<ActionResult>, tid: string, kind: AgentKind,
  actionType: string, getZone: () => Promise<string>, at: Date, onError: (e: unknown) => void,
) {
  try {
    const localDate = isoDate(Math.floor((at.getTime() + offsetAt(await getZone(), at.getTime())) / DAY_MS));
    await dispatch(agentCommand(tid, actionType, `agent:${kind}:cost-warn:${localDate}`, "agent_settings", tid,
      { agentKind: kind, localDate }));
  } catch (e) { onError(e); }
}
export interface Timers { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void }
export async function callWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>, timeoutMs: number, timeoutError: () => Error,
  timers: Timers = globalThis, poll?: { intervalMs: number; check: () => Promise<string | null> },
): Promise<T> {
  const ctrl = new AbortController();
  const deadline = timers.setTimeout(() => ctrl.abort(timeoutError()), timeoutMs);
  let handle: unknown, polling = (poll?.intervalMs ?? 0) > 0;
  const watch = () => {
    handle = timers.setTimeout(() => poll!.check()
      .then((s) => { if (s) ctrl.abort(new Error(`Agent stopped: ${s}`)); }).catch(() => undefined)
      .finally(() => { if (polling && !ctrl.signal.aborted) watch(); }), poll!.intervalMs);
  };
  if (polling) watch();
  try { return await abortable(work(ctrl.signal), ctrl.signal); }
  finally { polling = false; timers.clearTimeout(deadline); timers.clearTimeout(handle); }
}
export const toggleKill = async (
  tx: Transaction, table: string, where: string, keyVals: readonly unknown[],
  kill: boolean, alreadyKilled: boolean, now: Date, actorId: string, note: string | null, touchUpdated = false,
) => {
  const upd = touchUpdated ? `, updated_at=$${keyVals.length + 1}` : "";
  if (kill && !alreadyKilled) {
    const k = keyVals.length;
    await tx.query(`UPDATE ${table} SET killed_at=$${k + 1}, killed_by=$${k + 2}, kill_note=$${k + 3}${upd} WHERE ${where}`,
      [...keyVals, now, actorId, note]);
  } else if (!kill && alreadyKilled) {
    await tx.query(`UPDATE ${table} SET killed_at=NULL, killed_by=NULL, kill_note=NULL${upd} WHERE ${where}`,
      touchUpdated ? [...keyVals, now] : [...keyVals]);
  }
};
/** Shared resumable run loop for follow-up and templated agent kinds (G-6, G-7, G-16). */
export async function runAgentLoop<C, S extends string, D extends { status: string; decisions: { reason: string | null }[] }>(o: {
  read: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  tenantId: string; runId: string; loadDetail: (tx: Transaction) => Promise<D | null>;
  beforeStart?: () => Promise<void>; start: () => Promise<unknown>;
  loadCandidates: (rem: number) => Promise<C[]>; itemKey: (c: C) => string;
  decidedElsewhere: (c: C) => Promise<{ stop: S | null } | null>;
  step: (c: C, key: string) => Promise<S | null>; isStop: (r: string) => r is S;
  ignoreConflict?: readonly string[]; breakConflict?: readonly string[];
  finish: (stop: S | null) => Promise<unknown>; onError: (c: C, error: unknown) => void;
}): Promise<D> {
  let started = await o.read(o.loadDetail);
  if (!started) { await o.beforeStart?.(); await o.start(); started = (await o.read(o.loadDetail))!; }
  if (started.status !== "running") return started;
  const max = (await o.read((tx) => qFirst<{ max_decisions: number }>(tx,
    "SELECT max_decisions FROM agent_runs WHERE tenant_id=$1 AND id=$2", [o.tenantId, o.runId])))!.max_decisions;
  let stop: S | null = started.decisions.map((d) => d.reason).find((r): r is S => r !== null && o.isStop(r)) ?? null;
  let failure: { error: unknown } | null = null;
  for (const c of stop ? [] : await o.loadCandidates(max - started.decisions.length)) {
    try {
      const done = await o.decidedElsewhere(c);
      if (done) { if (done.stop) { stop = done.stop; break; } continue; }
      const hit = await o.step(c, o.itemKey(c));
      if (hit) { stop = hit; break; }
    } catch (error) {
      if (error instanceof Conflict) {
        const r = String(error.details.reason ?? "");
        if (r === "run_limit" || r === "run_closed" || o.breakConflict?.includes(r)) break;
        if (o.ignoreConflict?.includes(r)) continue;
        const done = r === "id_in_use" ? await o.decidedElsewhere(c).catch(() => null) : null;
        if (done) { if (done.stop) { stop = done.stop; break; } continue; }
      }
      o.onError(c, error); failure ??= { error };
    }
  }
  if (failure && !stop) throw failure.error;
  await o.finish(stop);
  return (await o.read(o.loadDetail))!;
}
export { isUniqueErr };
