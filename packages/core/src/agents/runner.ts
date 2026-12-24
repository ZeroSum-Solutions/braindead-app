// M6 run loop (agents.md G-6..G-9, G-15..G-17, G-22, G-29).
import {
  followUpDecisionOutputSchema, followUpDraftSchema, followUpRunOutputSchema, isStopReason,
  type ActionCommand, type ActionResult, type AgentKind, type FollowUpRunDetail,
  type FollowUpStopReason, type FollowUpSwitchReason,
} from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import {
  buildPrompt, checkCandidate, draftsToday, findCandidates, gate, loadControls, readGlobalKilled, type Candidate,
} from "./controls.js";
import {
  FAKE_MODEL_PRICES, atWarningLine, executeReservedCall, priceFor, reserveModelCall, worstCase, type ModelPrices,
} from "./cost.js";
import { COST_WARN_ACTION, DRAFT_ACTION, FINISH_RUN_ACTION, SKIP_ACTION, START_RUN_ACTION } from "./handlers.js";
import type { FollowUpModel } from "./model.js";
import { getRun, loadDecision } from "./records.js";
import { agentCommand, runAgentLoop, warnCost, type Timers } from "./shared.js";

export interface FollowUpRunConfig { readonly maxCandidatesPerRun: number }
export interface FollowUpRunReport {
  readonly tenantId: string; readonly runId: string; readonly intakeItemId: string; readonly error: unknown;
}
export type RunTimers = Timers;
export const DEFAULT_MODEL_TIMEOUT_MS = 5_000;
export const DEFAULT_KILL_POLL_MS = 1_000;
export class ModelTimedOut extends Error {
  constructor(ms: number) { super(`Model gave no draft within ${ms} ms`); this.name = "ModelTimedOut"; }
}
export interface FollowUpRunDeps {
  readonly db: ScopedDatabase; readonly clock: { now(): Date }; readonly model: FollowUpModel;
  readonly config: FollowUpRunConfig; readonly report?: (event: FollowUpRunReport) => void;
  readonly modelPrices?: ModelPrices; readonly modelTimeoutMs?: number;
  readonly timers?: RunTimers; readonly killPollMs?: number;
  readonly dispatch: (command: ActionCommand) => Promise<ActionResult>;
  /** G-29: throws `lease_lost` once the run is another worker's, so no more model calls are paid for it. */
  readonly requireClaim?: (tx: Transaction) => Promise<void>;
}
const KIND: AgentKind = "inquiry_followup";
export const followUpRunId = (tenantId: string, key: string) => derivedId(tenantId, key, "agent-run");

async function precheck(tx: Transaction, tenantId: string, candidate: Candidate, now: Date) {
  const controls = await loadControls(tx, tenantId, false);
  let stop = gate(controls, await readGlobalKilled(tx, false), now);
  if (!stop && (await draftsToday(tx, tenantId, now)) >= controls.settings.maxDraftsPerDay) stop = "daily_cap";
  return stop ? { stop, skip: null } : { stop: null, skip: await checkCandidate(tx, tenantId, candidate, controls.settings, now) };
}

export interface FollowUpRunRef { readonly runId: string; readonly requestedBy: string | null }
/** G-6: opens the run, or answers it as it stands when it is open or closed already. */
export async function openFollowUpRun(
  { db, dispatch, config }: Pick<FollowUpRunDeps, "db" | "dispatch" | "config">, tenantId: string, { runId, requestedBy }: FollowUpRunRef,
): Promise<FollowUpRunDetail> {
  const detail = () => db.tenant(tenantId, (tx) => getRun(tx, tenantId, runId));
  const found = await detail();
  if (found) return found;
  parseOrFail(followUpRunOutputSchema, await dispatch(agentCommand(tenantId, START_RUN_ACTION, `agent:start:${runId}`, "agent_run", runId,
    { runId, requestedBy, maxDecisions: config.maxCandidatesPerRun })));
  return (await detail())!;
}
export const finishFollowUpRun = async (
  dispatch: FollowUpRunDeps["dispatch"], tenantId: string, runId: string, stopReason: FollowUpStopReason | null,
) => parseOrFail(followUpRunOutputSchema,
  // The reason is in the key: whoever comes second with another one gets the closed run as it stands.
  await dispatch(agentCommand(tenantId, FINISH_RUN_ACTION, `agent:finish:${runId}${stopReason ? `:${stopReason}` : ""}`, "agent_run", runId,
    { runId, stopReason }))).result;

export async function runFollowUps(deps: FollowUpRunDeps, tenantId: string, input: FollowUpRunRef): Promise<FollowUpRunDetail> {
  const { runId } = input;
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, work);
  const now = () => new Date(deps.clock.now().getTime());
  const prices = deps.modelPrices ?? FAKE_MODEL_PRICES;
  const timeoutMs = deps.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  priceFor(prices, deps.model.model);
  const decide = async (action: string, key: string, payload: Record<string, unknown> & { followupId: string }) =>
    parseOrFail(followUpDecisionOutputSchema, await deps.dispatch(
      agentCommand(tenantId, action, key, "agent_followup", payload.followupId, payload))).result;
  const warn = (at: Date) => warnCost(deps.dispatch, tenantId, KIND, COST_WARN_ACTION,
    async () => (await read((tx) => loadControls(tx, tenantId, false))).settings.timeZone, at,
    (error) => deps.report?.({ tenantId, runId, intakeItemId: "", error }));
  const stopOf = (reason: string | null): FollowUpSwitchReason | null =>
    reason && isStopReason(reason as never) ? (reason as FollowUpSwitchReason) : null;

  return runAgentLoop<Candidate, FollowUpStopReason, FollowUpRunDetail>({
    read, tenantId, runId, loadDetail: (tx) => getRun(tx, tenantId, runId),
    start: () => openFollowUpRun(deps, tenantId, input),
    // Never more than this worker's own limit, which its lease and the scheduler's budget are made for (G-13, G-29).
    loadCandidates: (rem) => read(async (tx) => findCandidates(tx, tenantId, (await loadControls(tx, tenantId, false)).settings, now(),
      Math.min(rem, deps.config.maxCandidatesPerRun), runId)),
    itemKey: (c) => `agent:item:${runId}:${c.intakeItemId}`,
    decidedElsewhere: async (c) => {
      const done = await read((tx) => loadDecision(tx, tenantId, derivedId(tenantId, `agent:item:${runId}:${c.intakeItemId}`, "agent-followup")));
      return done && { stop: stopOf(done.reason) };
    },
    isStop: (r): r is FollowUpStopReason => isStopReason(r as never),
    onError: (c, error) => deps.report?.({ tenantId, runId, intakeItemId: c.intakeItemId, error }),
    finish: (stopReason) => finishFollowUpRun(deps.dispatch, tenantId, runId, stopReason),
    async step(c, key) {
      const followupId = derivedId(tenantId, key, "agent-followup");
      const ref = { followupId, runId, intakeItemId: c.intakeItemId, contactId: c.contactId };
      const checked = await read((tx) => precheck(tx, tenantId, c, now()));
      if (checked.stop) return checked.stop;
      if (checked.skip) { await decide(SKIP_ACTION, `${key}:skip`, { ...ref, reason: checked.skip }); return null; }
      const prompt = await read((tx) => buildPrompt(tx, tenantId, c));
      const res = await read(async (tx) => {
        const reserved = await reserveModelCall(tx, tenantId, {
          callKeyBase: `agent:${KIND}:model:${runId}:${c.intakeItemId}`, runId, kind: KIND,
          subjectId: c.intakeItemId, lane: deps.model.lane, model: deps.model.model,
        }, worstCase(prices, deps.model, deps.model.request(prompt)), now);
        await deps.requireClaim?.(tx); // Last, because the claim can end while this waits for its locks.
        return reserved;
      });
      if (res.status === "run_closed") return null;
      if (res.status === "cost_cap") {
        if (atWarningLine(res.spent, res.capMicros)) await warn(now());
        return "cost_cap";
      }
      if (res.status === "company_budget") return "company_budget";
      if (res.status === "agents_stopped") return "tenant_killed";
      // G-29: a worker that died left this call out. Its answer is lost and may be billed, so only the next run asks again.
      if (res.status === "exists") { await decide(SKIP_ACTION, `${key}:skip`, { ...ref, reason: "model_error" }); return null; }
      const call = await executeReservedCall({
        read, tenantId, runId, prices, model: deps.model.model, reserved: res, warn, now, timeoutMs, requireClaim: deps.requireClaim,
        onOverrun: (error) => deps.report?.({ tenantId, runId, intakeItemId: c.intakeItemId, error }),
        timeoutError: () => new ModelTimedOut(timeoutMs), timers: deps.timers ?? globalThis,
        poll: { intervalMs: deps.killPollMs ?? DEFAULT_KILL_POLL_MS,
          check: () => read(async (tx) => gate(await loadControls(tx, tenantId, false), await readGlobalKilled(tx, false), deps.clock.now())) },
        invoke: (signal) => deps.model.draft(prompt, signal),
        validate: (out) => { const p = followUpDraftSchema.safeParse(out); return p.success ? p.data : null; },
      });
      if (!call.ok) {
        await decide(SKIP_ACTION, `${key}:skip`, { ...ref, reason: call.outcome === "invalid" ? "model_invalid" : "model_error" });
        return null;
      }
      const decision = await decide(DRAFT_ACTION, `${key}:draft`, {
        ...ref, replyId: derivedId(tenantId, key, "inbox_reply"),
        approvalId: derivedId(tenantId, key, "approval-record"), subject: call.value.subject, body: call.value.body,
      });
      return stopOf(decision.reason);
    },
  });
}
