// M6 run loop (agents.md G-6..G-9, G-15..G-17, G-22).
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
}
const KIND: AgentKind = "inquiry_followup";
export const followUpRunId = (tenantId: string, key: string) => derivedId(tenantId, key, "agent-run");

async function precheck(tx: Transaction, tenantId: string, candidate: Candidate, now: Date) {
  const controls = await loadControls(tx, tenantId, false);
  let stop = gate(controls, await readGlobalKilled(tx, false), now);
  if (!stop && (await draftsToday(tx, tenantId, now)) >= controls.settings.maxDraftsPerDay) stop = "daily_cap";
  return stop ? { stop, skip: null } : { stop: null, skip: await checkCandidate(tx, tenantId, candidate, controls.settings, now) };
}

export async function runFollowUps(
  deps: FollowUpRunDeps, tenantId: string, input: { readonly key: string; readonly requestedBy: string | null },
): Promise<FollowUpRunDetail> {
  const runId = followUpRunId(tenantId, input.key);
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, work);
  const now = () => new Date(deps.clock.now().getTime());
  const prices = deps.modelPrices ?? FAKE_MODEL_PRICES;
  const timeoutMs = deps.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  priceFor(prices, deps.model.model);
  const cmd = (action: string, key: string, type: "agent_run" | "agent_followup", id: string, payload: Record<string, unknown>) =>
    deps.dispatch(agentCommand(tenantId, action, key, type, id, payload));
  const decide = async (action: string, key: string, payload: Record<string, unknown> & { followupId: string }) =>
    parseOrFail(followUpDecisionOutputSchema, await cmd(action, key, "agent_followup", payload.followupId, payload)).result;
  const warn = (at: Date) => warnCost(deps.dispatch, tenantId, KIND, COST_WARN_ACTION,
    async () => (await read((tx) => loadControls(tx, tenantId, false))).settings.timeZone, at,
    (error) => deps.report?.({ tenantId, runId, intakeItemId: "", error }));
  const stopOf = (reason: string | null): FollowUpSwitchReason | null =>
    reason && isStopReason(reason as never) ? (reason as FollowUpSwitchReason) : null;

  return runAgentLoop<Candidate, FollowUpStopReason, FollowUpRunDetail>({
    read, tenantId, runId, loadDetail: (tx) => getRun(tx, tenantId, runId),
    start: async () => parseOrFail(followUpRunOutputSchema, await cmd(START_RUN_ACTION, `agent:start:${runId}`, "agent_run", runId,
      { runId, requestedBy: input.requestedBy, maxDecisions: deps.config.maxCandidatesPerRun })),
    loadCandidates: (rem) => read(async (tx) =>
      findCandidates(tx, tenantId, (await loadControls(tx, tenantId, false)).settings, now(), rem, runId)),
    itemKey: (c) => `agent:item:${runId}:${c.intakeItemId}`,
    decidedElsewhere: async (c) => {
      const done = await read((tx) => loadDecision(tx, tenantId, derivedId(tenantId, `agent:item:${runId}:${c.intakeItemId}`, "agent-followup")));
      return done && { stop: stopOf(done.reason) };
    },
    isStop: (r): r is FollowUpStopReason => isStopReason(r as never),
    onError: (c, error) => deps.report?.({ tenantId, runId, intakeItemId: c.intakeItemId, error }),
    finish: (stopReason) => cmd(FINISH_RUN_ACTION, `agent:finish:${runId}`, "agent_run", runId, { runId, stopReason })
      .then((res) => parseOrFail(followUpRunOutputSchema, res)),
    async step(c, key) {
      const followupId = derivedId(tenantId, key, "agent-followup");
      const ref = { followupId, runId, intakeItemId: c.intakeItemId, contactId: c.contactId };
      const checked = await read((tx) => precheck(tx, tenantId, c, now()));
      if (checked.stop) return checked.stop;
      if (checked.skip) { await decide(SKIP_ACTION, `${key}:skip`, { ...ref, reason: checked.skip }); return null; }
      const prompt = await read((tx) => buildPrompt(tx, tenantId, c));
      const res = await read((tx) => reserveModelCall(tx, tenantId, {
        callKeyBase: `agent:${KIND}:model:${runId}:${c.intakeItemId}`, runId, kind: KIND,
        subjectId: c.intakeItemId, lane: deps.model.lane, model: deps.model.model,
      }, worstCase(prices, deps.model, deps.model.request(prompt)), now));
      if (res.status === "run_closed") return null;
      if (res.status === "cost_cap") {
        if (atWarningLine(res.spent, res.capMicros)) await warn(now());
        return "cost_cap";
      }
      if (res.status === "company_budget") return "company_budget";
      if (res.status === "agents_stopped") return "tenant_killed";
      if (res.status === "exists") throw new Error("A model call for this inquiry is already out");
      const call = await executeReservedCall({
        read, tenantId, runId, prices, model: deps.model.model, reserved: res, warn, now, timeoutMs,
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
