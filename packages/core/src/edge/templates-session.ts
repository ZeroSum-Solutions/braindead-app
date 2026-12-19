// Edge for templated agent kinds and message templates (agents.md G-19, G-20, approvals.md A-15).
import * as C from "@zs/contracts";
import { agentActorId } from "../agents/controls.js";
import { FAKE_MODEL_PRICES, priceFor, type ModelPrices } from "../agents/cost.js";
import type { TextModel } from "../agents/model.js";
import { scheduledKindRunKey } from "../agents/schedule.js";
import { readClock } from "../booking/slots.js";
import { requireMember } from "../members/access.js";
import { runTemplatedKind, type TemplatedRunDeps } from "../templates/runner.js";
import type { BookingLinkProvider, KindRunDetail } from "../templates/send.js";
import { loadTemplateState, templateIdFor } from "../templates/store.js";
import { TEMPLATE_SUGGESTION_LANE, suggestTemplate } from "../templates/suggest.js";
import { agentAuthorizeFor, stallAgentRun } from "./agent-session.js";
import { assertMaxCandidates, directCommand, parsePrincipal, toJson } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { createSession, directDispatch, memberDispatch, parseInput, type EdgeDependencies, type Principal } from "./session.js";

const kindOf = (raw: unknown): C.TemplatedKind => {
  const p = C.templatedKindSchema.safeParse(raw);
  if (!p.success) throw new C.NotFound();
  return p.data;
};
export function createTemplateSession(deps: EdgeDependencies, principal: Principal) {
  const { tenantId, actorId } = parsePrincipal(principal), run = memberDispatch(deps, { tenantId, actorId });
  const keyOf = (raw: unknown) => parseInput(C.idempotencyKeySchema, raw, "Idempotency-Key");
  const loadState = (kind: C.TemplatedKind) => deps.db.tenant(tenantId, async (tx) => {
    await requireMember(tx, tenantId, actorId, "agents");
    return loadTemplateState(tx, tenantId, kind, new Date(readClock(deps.clock)));
  });
  return {
    getTemplate: (rawKind: unknown) => loadState(kindOf(rawKind)),
    async createRevision(rawKind: unknown, body: unknown, rawKey: unknown) {
      const kind = kindOf(rawKind), req = parseInput(C.createTemplateRevisionRequestSchema, body), key = keyOf(rawKey);
      const templateId = templateIdFor(tenantId, kind);
      const payload = toJson({ templateId, revisionId: derivedId(tenantId, key, "template-revision"), agentKind: kind, ...req });
      const cmd = directCommand(tenantId, key, C.TEMPLATE_REVISION_CREATE_ACTION, "message_template", templateId, payload);
      return parseInput(C.templateStateOutputSchema, await run(cmd), "result").result;
    },
    /** A-15: verify digest matches revision before requesting and approving its standing grant. */
    async approveTemplate(rawKind: unknown, body: unknown, rawKey: unknown) {
      const kind = kindOf(rawKind), req = parseInput(C.approveTemplateRequestSchema, body), key = keyOf(rawKey);
      const state = await loadState(kind), rev = state.revisions.find((r) => r.revision === req.revision);
      if (!rev) throw new C.NotFound("That revision does not exist");
      if (rev.contentDigest !== req.contentDigest)
        throw new C.Conflict("The template changed since it was approved", { reason: "template_changed" });
      if (!rev.current)
        throw new C.Conflict("The revision is no longer the template's current one", { reason: "template_superseded" });
      const session = createSession(deps, principal);
      const label = kind === "appointment_reminder" ? "appointment reminder" : "review request";
      const pending = await session.requestApproval({
        action: {
          actionType: C.TEMPLATE_STANDING_GRANT_ACTION, target: { type: "message_template_revision", id: rev.id },
          payload: { templateId: state.templateId, revision: rev.revision, contentDigest: rev.contentDigest },
        },
        summary: `Send the ${label} wording, revision ${rev.revision}`,
        expiresInMinutes: req.expiresInMinutes ?? STANDING_APPROVAL_MINUTES,
      }, key);
      return session.approveApproval(pending.result.id, {}, `tpl-approve-${derivedId(tenantId, key, "template-approve")}`);
    },
  };
}
export type TemplateSession = ReturnType<typeof createTemplateSession>;
export interface TemplatedAgentsConfig {
  readonly maxCandidatesPerRun: number; readonly bookingLink?: BookingLinkProvider; readonly report?: TemplatedRunDeps["report"];
  readonly suggestion?: {
    readonly model: TextModel<typeof TEMPLATE_SUGGESTION_LANE>; readonly prices?: ModelPrices;
    readonly timeoutMs?: number; readonly report?: (event: { tenantId: string; error: unknown }) => void;
  };
}
export const STANDING_APPROVAL_MINUTES = 43_200;
export function createTemplatedAgents(deps: EdgeDependencies, agents: TemplatedAgentsConfig) {
  assertMaxCandidates(agents.maxCandidatesPerRun);
  const { suggestion } = agents, prices = suggestion?.prices ?? FAKE_MODEL_PRICES;
  if (suggestion) {
    if (suggestion.model.lane !== TEMPLATE_SUGGESTION_LANE)
      throw new C.ValidationFailed("Template suggestions use the no_personal_data lane");
    priceFor(prices, suggestion.model.model);
  }
  const principalFor = (tId: string, kind: C.TemplatedKind) => directDispatch(
    deps, tId, agentActorId(tId, kind), agentAuthorizeFor(kind), agents.bookingLink ? { bookingLink: agents.bookingLink } : {});
  const runKind = (kind: C.TemplatedKind, tId: string, key: string, requestedBy: string | null): Promise<KindRunDetail> =>
    runTemplatedKind({
      db: deps.db, clock: deps.clock, maxCandidatesPerRun: agents.maxCandidatesPerRun, dispatch: principalFor(tId, kind),
      ...(agents.bookingLink ? { bookingLink: agents.bookingLink } : {}), ...(agents.report ? { report: agents.report } : {}),
    }, tId, { kind, key, requestedBy });
  const memberCheck = async (principal: Principal, rawKind: unknown, rawKey: unknown) => {
    const kind = kindOf(rawKind), key = parseInput(C.idempotencyKeySchema, rawKey, "Idempotency-Key");
    const { tenantId, actorId } = parsePrincipal(principal);
    await deps.db.tenant(tenantId, (tx) => requireMember(tx, tenantId, actorId, "agents"));
    return { kind, key, tenantId, actorId };
  };
  return {
    runScheduled: (kind: C.TemplatedKind, tenantId: string, slot: string) =>
      runKind(kind, C.uuidSchema.parse(tenantId), scheduledKindRunKey(kind, slot), null),
    async runForMember(principal: Principal, rawKind: unknown, body: unknown, rawKey: unknown) {
      parseInput(C.startFollowUpRunRequestSchema, body);
      const { kind, key, tenantId, actorId } = await memberCheck(principal, rawKind, rawKey);
      return runKind(kind, tenantId, `member:${kind}:${actorId}:${key}`, actorId);
    },
    stallRun: (kind: C.TemplatedKind, tenantId: string, runId: string) => {
      const tenant = C.uuidSchema.parse(tenantId);
      return stallAgentRun(principalFor(tenant, kind), tenant, kind, runId);
    },
    suggestionsOn: suggestion !== undefined,
    async suggest(principal: Principal, rawKind: unknown, body: unknown, rawKey: unknown) {
      if (!suggestion) throw new C.NotFound();
      const req = parseInput(C.suggestTemplateRequestSchema, body);
      const { kind, key, tenantId, actorId } = await memberCheck(principal, rawKind, rawKey);
      return suggestTemplate({
        db: deps.db, clock: deps.clock, model: suggestion.model, prices, dispatch: principalFor(tenantId, kind),
        ...(suggestion.timeoutMs !== undefined ? { timeoutMs: suggestion.timeoutMs } : {}),
        ...(suggestion.report ? { report: suggestion.report } : {}),
      }, tenantId, { kind, channel: req.channel, key: `member:${actorId}:${key}` });
    },
  };
}
export type TemplatedAgents = ReturnType<typeof createTemplatedAgents>;
