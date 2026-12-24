// M6 agent edge (agents.md G-1, G-6, G-11, G-14, G-16, G-29).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { agentActorId } from "../agents/controls.js";
import { FAKE_MODEL_PRICES, type ModelPrices } from "../agents/cost.js";
import { AGENT_COMMON_ACTIONS, AGENT_KIND_ACTIONS, COST_WARN_ACTION, STALL_RUN_ACTION } from "../agents/handlers.js";
import { assertKindModel } from "../agents/lanes.js";
import type { FollowUpModel } from "../agents/model.js";
import {
  DEFAULT_MODEL_TIMEOUT_MS, finishFollowUpRun, followUpRunId, openFollowUpRun, runFollowUps, type FollowUpRunReport, type RunTimers,
} from "../agents/runner.js";
import { scheduledRunKey } from "../agents/schedule.js";
import { loadTask, requireClaim, runTaskKey, type TaskStep } from "../agents/tasks.js";
import { asObj } from "../common.js";
import { requireMember } from "../members/access.js";
import { assertMaxCandidates, directCommand, parseInput, parseKey, parsePrincipal } from "./dispatch-util.js";
import { createSeatSession, type TaskClaim } from "./seat-session.js";
import { directDispatch, type Authorize, type EdgeDependencies, type Principal } from "./session.js";

/** G-1, G-14: principal runs only its kind's actions plus common actions scoped to its own kind. */
export const agentAuthorizeFor = (kind: C.AgentKind): Authorize => async (_tx, b) => {
  const common = AGENT_COMMON_ACTIONS.includes(b.actionType);
  if (b.actorId !== agentActorId(b.tenantId, kind) || (!common && !AGENT_KIND_ACTIONS[kind].includes(b.actionType))
    || (common && asObj(b.payload)?.agentKind !== kind)) throw new C.TenantDenied();
};
export const agentAuthorize: Authorize = agentAuthorizeFor("inquiry_followup");
/** G-16: shared stall helper for follow-up and templated agent kinds. */
export async function stallAgentRun(
  dispatch: (cmd: C.ActionCommand) => Promise<C.ActionResult>, tenantId: string, kind: C.AgentKind, runId: string,
) {
  const id = C.uuidSchema.parse(runId);
  const res = await dispatch(directCommand(
    tenantId, `agent:${kind}:stall:${id}`, STALL_RUN_ACTION, "agent_run", id, { runId: id, agentKind: kind }));
  return parseInput(C.followUpRunOutputSchema, res, "result").result;
}
export interface FollowUpAgentConfig {
  readonly model: FollowUpModel; readonly maxCandidatesPerRun: number; readonly report?: (e: FollowUpRunReport) => void;
  readonly modelPrices?: ModelPrices; readonly modelTimeoutMs?: number; readonly timers?: RunTimers; readonly killPollMs?: number;
}
const conflictReason = (error: unknown) => (error instanceof C.Conflict ? String(error.details.reason ?? "") : "");
/** G-29: what refused the claim of an open run that nobody works, and the reason that closes the run. */
const CLOSES: Readonly<Record<string, C.FollowUpStopReason>> = {
  agents_stopped: "tenant_killed", global_killed: "global_killed", plan_read_only: "cost_cap" };
/** The step is not to be taken now, or someone else took it: nothing is wrong. */
const NOT_NOW = new Set([...Object.keys(CLOSES), "task_not_claimable", "task_not_waiting", "approval_open", "lease_lost", "lease_active"]);
const HOUR = 3_600_000;
export function createFollowUpAgent(deps: EdgeDependencies, agent: FollowUpAgentConfig) {
  assertMaxCandidates(agent.maxCandidatesPerRun);
  const prices = agent.modelPrices ?? FAKE_MODEL_PRICES;
  assertKindModel("inquiry_followup", agent.model, prices);
  const dispatchFor = (t: string) => directDispatch(deps, t, agentActorId(t), agentAuthorize);
  // Twice the longest the model may take, and a minute for the rest: only a dead worker loses its lease.
  const leaseMs = Math.min(HOUR, 60_000 + 2 * agent.maxCandidatesPerRun * (agent.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS));
  const runDeps = (tenant: string) => ({
    db: deps.db, clock: deps.clock, model: agent.model, config: { maxCandidatesPerRun: agent.maxCandidatesPerRun },
    modelPrices: prices, dispatch: dispatchFor(tenant),
    ...(agent.modelTimeoutMs !== undefined ? { modelTimeoutMs: agent.modelTimeoutMs } : {}),
    ...(agent.timers ? { timers: agent.timers } : {}), ...(agent.killPollMs !== undefined ? { killPollMs: agent.killPollMs } : {}),
    ...(agent.report ? { report: agent.report } : {}),
  });
  /** G-29: works a run under the claim of its task. A run that is closed already only closes its task. */
  const work = async (tenant: string, claim: TaskClaim): Promise<{ run: C.FollowUpRunDetail; worked: boolean }> => {
    const { complete, fail } = createSeatSession(deps, tenant, "assistant"), on = runDeps(tenant);
    const ref = { runId: claim.task.input.runId!, requestedBy: claim.task.onBehalfOf };
    const held = (tx: Transaction) => requireClaim(tx, tenant, claim.task.id, claim.leaseToken, deps.clock.now());
    // Every step of the run ends with a look at the claim, after all its locks, and is undone without it. Only a cost warning may come late.
    const step = directDispatch({ ...deps, db: { ...deps.db, tenant: (id, action, o) =>
      deps.db.tenant(id, async (tx) => { const result = await action(tx); await held(tx); return result; }, o) } },
    tenant, agentActorId(tenant), agentAuthorize);
    const dispatch = (cmd: C.ActionCommand) => (cmd.actionType === COST_WARN_ACTION ? on.dispatch : step)(cmd);
    let run: C.FollowUpRunDetail, worked = false;
    try {
      run = await openFollowUpRun(on, tenant, ref); worked = run.status === "running";
      if (worked) run = await runFollowUps({ ...on, dispatch, requireClaim: held }, tenant, ref);
    } catch (error) {
      if (conflictReason(error) === "lease_lost") return { run: await openFollowUpRun(on, tenant, ref), worked };
      await fail(claim, "worker_error").catch(() => undefined); throw error;
    }
    const { status, drafted, skipped, stopReason } = run;
    // A stop cancelled the task, or the lease ended: the run is closed all the same, and the next claim closes the task.
    await complete(claim, { status, drafted, skipped, stopReason })
      .catch((error: unknown) => { if (conflictReason(error) !== "lease_lost") throw error; });
    return { run, worked };
  };
  const run = async (tenantId: string, key: string, requestedBy: string | null): Promise<C.FollowUpRunDetail> => {
    const tenant = C.uuidSchema.parse(tenantId), ref = { runId: followUpRunId(tenant, key), requestedBy }, on = runDeps(tenant);
    const asItStands = () => openFollowUpRun(on, tenant, ref);
    const close = async (reason: C.FollowUpStopReason) => (await finishFollowUpRun(on.dispatch, tenant, ref.runId, reason), asItStands());
    const opened = await asItStands();
    if (opened.status !== "running") return opened;
    const seat = createSeatSession(deps, tenant, "assistant");
    let claim: TaskClaim;
    try {
      const { id } = await seat.queue(runTaskKey(ref.runId), "inquiry_followup_run", { runId: ref.runId }, requestedBy);
      let task = (await deps.db.tenant(tenant, (tx) => loadTask(tx, tenant, id)))!; // A repeated queue step answers its first result.
      if (task.status === "claimed") task = await seat.expire(id, task.attempt); // Refused while its worker has the lease.
      if (task.status === "failed") return close("stalled");
      claim = await seat.claim(id, leaseMs);
    } catch (error) {
      const reason = conflictReason(error), stop = CLOSES[reason];
      if (stop) return close(stop);
      if (NOT_NOW.has(reason)) return asItStands();
      throw error;
    }
    return (await work(tenant, claim)).run;
  };
  return {
    /** G-16: answers null when a worker claimed the run after the sweep listed it. */
    stallRun: (tId: string, runId: string): Promise<C.FollowUpRun | null> => {
      const t = C.uuidSchema.parse(tId);
      return stallAgentRun(dispatchFor(t), t, "inquiry_followup", runId)
        .catch((error: unknown) => { if (conflictReason(error) === "lease_active") return null; throw error; });
    },
    runScheduled: (tId: string, slot: string) => run(tId, scheduledRunKey(slot), null),
    /** One step `openTaskSteps` found: ends a dead worker's lease and continues its run. Answers the run when it worked it. */
    async takeStep(s: TaskStep): Promise<C.FollowUpRunDetail | null> {
      const seat = createSeatSession(deps, s.tenantId, s.seat);
      let claim: TaskClaim;
      try {
        if (s.step === "settle") return await seat.settle(s.taskId), null;
        if (s.step === "expire" && (await seat.expire(s.taskId, s.attempt)).status !== "queued") return null;
        if (s.type !== "inquiry_followup_run") return null;
        claim = await seat.claim(s.taskId, leaseMs);
      } catch (error) { if (NOT_NOW.has(conflictReason(error))) return null; throw error; }
      const { run: done, worked } = await work(s.tenantId, claim);
      return worked && done.status !== "running" ? done : null;
    },
    async runForMember(principal: Principal, body: unknown, rawKey: unknown) {
      parseInput(C.startFollowUpRunRequestSchema, body);
      const key = parseKey(rawKey), { tenantId, actorId } = parsePrincipal(principal);
      await deps.db.tenant(tenantId, (tx) => requireMember(tx, tenantId, actorId, "agents"));
      return parseInput(C.followUpRunDetailSchema, await run(tenantId, `member:${actorId}:${key}`, actorId), "result");
    },
  };
}
export type FollowUpAgent = ReturnType<typeof createFollowUpAgent>;
