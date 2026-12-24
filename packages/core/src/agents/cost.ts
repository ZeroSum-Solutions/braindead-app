// Agent usage and daily cost cap (agents.md G-15, PL-27). Money is USD millionths ("micros").
import { ValidationFailed, type AgentKind, type AgentLane } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { lockTenantPlanShared, planModelCap } from "../billing/plan-gate.js";
import { derivedId } from "../edge/ids.js";
import { FAKE_MODEL_ID, type ModelUsage, type TextModel, type TextModelRequest, type TextModelResult } from "./model.js";
import { DAY_MS, callWithTimeout, countSince, qOne, qRows, validUsage, type Timers } from "./shared.js";

export interface ModelPrice { readonly inputMicrosPerMillionTokens: number; readonly outputMicrosPerMillionTokens: number }
export type ModelPrices = Readonly<Record<string, ModelPrice>>;
export const FAKE_MODEL_PRICES: ModelPrices = Object.freeze({
  [FAKE_MODEL_ID]: Object.freeze({ inputMicrosPerMillionTokens: 350_000, outputMicrosPerMillionTokens: 750_000 }),
});
export const priceFor = (prices: ModelPrices, model: string) =>
  prices[model] ?? (() => { throw new ValidationFailed(`The model ${model} has no price in modelPrices`); })();
export const priceUsage = (prices: ModelPrices, model: string, u: ModelUsage) => {
  const p = priceFor(prices, model);
  return Math.ceil((u.inputTokens * p.inputMicrosPerMillionTokens + u.outputTokens * p.outputMicrosPerMillionTokens) / 1_000_000);
};
/** Room for the text a provider adds around the body we send: its own system message, roles and separators. */
export const PROVIDER_FRAMING_TOKENS = 256;
/** G-15: upper bound of one call. A token is at least one byte, so the complete body bounds the input. */
export function worstCase(prices: ModelPrices, model: Pick<TextModel, "model" | "requestBytes">, req: TextModelRequest) {
  const bytes = model.requestBytes(req);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ValidationFailed(`The model ${model.model} gave no valid request size`);
  const u = { inputTokens: bytes + PROVIDER_FRAMING_TOKENS, outputTokens: req.maxOutputTokens };
  return { ...u, costMicros: priceUsage(prices, model.model, u) };
}
export const atWarningLine = (spent: number, cap: number) => cap > 0 && spent * 5 >= cap * 4;
export const costSpent = (tx: Transaction, tid: string, kind: AgentKind, now: Date) => countSince(tx,
  "SELECT coalesce(sum(cost_micros), 0)::text AS n FROM agent_model_calls WHERE tenant_id=$1 AND agent_kind=$2 AND created_at > $3",
  [tid, kind, new Date(now.getTime() - DAY_MS)]);
export async function effectiveCostCap(tx: Transaction, tid: string, kind: AgentKind, cap: number, now: Date) {
  const plan = await planModelCap(tx, tid, kind, now);
  return plan === null ? cap : Math.min(cap, plan);
}
export type Reservation =
  | { readonly status: "reserved"; readonly callKey: string; readonly spentBefore: number;
      readonly spentAfter: number; readonly capMicros: number }
  | { readonly status: "cost_cap"; readonly spent: number; readonly capMicros: number }
  | { readonly status: "exists" } | { readonly status: "run_closed" };
const runIsOpen = async (tx: Transaction, tid: string, runId: string | null) => runId === null ||
  (await qOne<{ status: string }>(tx, "SELECT status FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR SHARE",
    [tid, runId]))?.status === "running";
/** Lock order (PL-27, G-16): plan (shared) -> settings (update) -> run (share), then read clock. */
export async function reserveModelCall(
  tx: Transaction, tid: string,
  call: { readonly callKeyBase: string; readonly runId: string | null; readonly kind: AgentKind;
    readonly subjectId: string | null; readonly lane: AgentLane; readonly model: string },
  worst: ReturnType<typeof worstCase>, clock: Date | (() => Date),
): Promise<Reservation> {
  await lockTenantPlanShared(tx, tid);
  const s = await qOne<{ max_cost_micros_per_day: number }>(tx,
    "SELECT max_cost_micros_per_day FROM agent_settings WHERE tenant_id=$1 AND agent_kind=$2 FOR UPDATE", [tid, call.kind]);
  if (!(await runIsOpen(tx, tid, call.runId))) return { status: "run_closed" };
  const now = typeof clock === "function" ? clock() : clock;
  const capMicros = await effectiveCostCap(tx, tid, call.kind, s?.max_cost_micros_per_day ?? 1_000_000, now);
  const prior = await qRows<{ outcome: string }>(tx, `SELECT outcome FROM agent_model_calls WHERE tenant_id=$1 AND agent_kind=$2
    AND run_id IS NOT DISTINCT FROM $3 AND subject_id IS NOT DISTINCT FROM $4`, [tid, call.kind, call.runId, call.subjectId]);
  if (prior.some((r) => r.outcome === "started")) return { status: "exists" };
  const callKey = `${call.callKeyBase}:${prior.length}`, spentBefore = await costSpent(tx, tid, call.kind, now);
  if (spentBefore + worst.costMicros > capMicros) return { status: "cost_cap", spent: spentBefore, capMicros };
  const ins = await tx.query(`INSERT INTO agent_model_calls (tenant_id, id, call_key, run_id, agent_kind, subject_id, lane, model,
      input_tokens, output_tokens, cost_micros, outcome, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'started',$12) ON CONFLICT (tenant_id, call_key) DO NOTHING`,
  [tid, derivedId(tid, callKey, "agent-model-call"), callKey, call.runId, call.kind, call.subjectId,
    call.lane, call.model, worst.inputTokens, worst.outputTokens, worst.costMicros, now]);
  return ins.rowCount === 0 ? { status: "exists" }
    : { status: "reserved", callKey, spentBefore, spentAfter: spentBefore + worst.costMicros, capMicros };
}
/** G-15/G-17: execute one reserved model call with 80% warning, timeout, usage check, and settlement. */
export async function executeReservedCall<T>(o: {
  read: <R>(w: (tx: Transaction) => Promise<R>) => Promise<R>;
  tenantId: string; runId: string | null; callKey: string; prices: ModelPrices; model: string;
  spentAfter: number; capMicros: number; warn: (at: Date) => Promise<void>; now: () => Date;
  timeoutMs: number; timeoutError: () => Error; timers?: Timers;
  poll?: { intervalMs: number; check: () => Promise<string | null> };
  invoke: (signal: AbortSignal) => Promise<TextModelResult>; validate: (out: unknown) => T | null;
}): Promise<{ ok: true; value: T } | { ok: false; outcome: "error" | "invalid" }> {
  if (atWarningLine(o.spentAfter, o.capMicros)) await o.warn(o.now());
  let res: TextModelResult | null = null;
  try { res = await callWithTimeout(o.invoke, o.timeoutMs, o.timeoutError, o.timers, o.poll); } catch { res = null; }
  const usage = res && validUsage(res) ? res.usage : null, value = res && usage ? o.validate(res.output) : null;
  const outcome: "ok" | "error" | "invalid" = !res || !usage ? "error" : value !== null ? "ok" : "invalid";
  await o.read(async (tx) => {
    if (!(await runIsOpen(tx, o.tenantId, o.runId))) return;
    const reqId = res?.providerRequestId?.slice(0, 200) || null;
    await tx.query(usage
      ? `UPDATE agent_model_calls SET outcome=$3, input_tokens=$4, output_tokens=$5, cost_micros=$6, provider_request_id=$7
          WHERE tenant_id=$1 AND call_key=$2 AND outcome='started'`
      : "UPDATE agent_model_calls SET outcome=$3, provider_request_id=$4 WHERE tenant_id=$1 AND call_key=$2 AND outcome='started'",
    usage ? [o.tenantId, o.callKey, outcome, usage.inputTokens, usage.outputTokens, priceUsage(o.prices, o.model, usage), reqId]
      : [o.tenantId, o.callKey, outcome, reqId]);
  });
  return value !== null ? { ok: true, value } : { ok: false, outcome: outcome === "invalid" ? "invalid" : "error" };
}
