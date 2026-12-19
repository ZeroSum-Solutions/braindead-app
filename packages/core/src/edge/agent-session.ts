// M6 agent edge (agents.md G-1, G-6, G-11, G-14, G-16).
import * as C from "@zs/contracts";
import { agentActorId } from "../agents/controls.js";
import { FAKE_MODEL_PRICES, type ModelPrices } from "../agents/cost.js";
import { AGENT_COMMON_ACTIONS, AGENT_KIND_ACTIONS, STALL_RUN_ACTION } from "../agents/handlers.js";
import { assertKindModel } from "../agents/lanes.js";
import type { FollowUpModel } from "../agents/model.js";
import { runFollowUps, type FollowUpRunReport, type RunTimers } from "../agents/runner.js";
import { scheduledRunKey } from "../agents/schedule.js";
import { requireMember } from "../members/access.js";
import { assertMaxCandidates, directCommand, parsePrincipal } from "./dispatch-util.js";
import { directDispatch, parseInput, type Authorize, type EdgeDependencies, type Principal } from "./session.js";

/** G-1, G-14: principal runs only its kind's actions plus common actions scoped to its own kind. */
export const agentAuthorizeFor = (kind: C.AgentKind): Authorize => async (_tx, b) => {
  const common = AGENT_COMMON_ACTIONS.includes(b.actionType);
  if (b.actorId !== agentActorId(b.tenantId, kind) || (!common && !AGENT_KIND_ACTIONS[kind].includes(b.actionType)))
    throw new C.TenantDenied();
  if (common && (b.payload as { agentKind?: unknown } | null)?.agentKind !== kind) throw new C.TenantDenied();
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
export function createFollowUpAgent(deps: EdgeDependencies, agent: FollowUpAgentConfig) {
  assertMaxCandidates(agent.maxCandidatesPerRun);
  const prices = agent.modelPrices ?? FAKE_MODEL_PRICES;
  assertKindModel("inquiry_followup", agent.model, prices);
  const dispatchFor = (t: string) => directDispatch(deps, t, agentActorId(t), agentAuthorize);
  const run = (tenantId: string, key: string, requestedBy: string | null) => {
    const tenant = C.uuidSchema.parse(tenantId);
    return runFollowUps({
      db: deps.db, clock: deps.clock, model: agent.model, config: { maxCandidatesPerRun: agent.maxCandidatesPerRun },
      modelPrices: prices, dispatch: dispatchFor(tenant),
      ...(agent.modelTimeoutMs !== undefined ? { modelTimeoutMs: agent.modelTimeoutMs } : {}),
      ...(agent.timers ? { timers: agent.timers } : {}), ...(agent.killPollMs !== undefined ? { killPollMs: agent.killPollMs } : {}),
      ...(agent.report ? { report: agent.report } : {}),
    }, tenant, { key, requestedBy });
  };
  return {
    stallRun: (tId: string, runId: string) => {
      const t = C.uuidSchema.parse(tId);
      return stallAgentRun(dispatchFor(t), t, "inquiry_followup", runId);
    },
    runScheduled: (tId: string, slot: string) => run(tId, scheduledRunKey(slot), null),
    async runForMember(principal: Principal, body: unknown, rawKey: unknown) {
      parseInput(C.startFollowUpRunRequestSchema, body);
      const key = parseInput(C.idempotencyKeySchema, rawKey, "Idempotency-Key");
      const { tenantId, actorId } = parsePrincipal(principal);
      await deps.db.tenant(tenantId, (tx) => requireMember(tx, tenantId, actorId, "agents"));
      return parseInput(C.followUpRunDetailSchema, await run(tenantId, `member:${actorId}:${key}`, actorId), "result");
    },
  };
}
export type FollowUpAgent = ReturnType<typeof createFollowUpAgent>;
