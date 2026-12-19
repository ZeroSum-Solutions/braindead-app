// Run loop of the templated kinds (agents.md G-19, G-20). Calls no model.
import {
  Conflict, KIND_RUN_FINISH_ACTION, KIND_RUN_START_ACTION, KIND_SKIP_ACTION, QUEUE_ACTIONS,
  kindDecisionOutputSchema, kindRunOutputSchema,
  type ActionCommand, type ActionResult, type TemplatedKind, type TemplatedSkipReason,
} from "@zs/contracts";
import type { ScopedDatabase, Transaction } from "@zs/db";
import { loadControls } from "../agents/controls.js";
import { followUpRunId } from "../agents/runner.js";
import { agentCommand, runAgentLoop } from "../agents/shared.js";
import { parseOrFail } from "../crm/rows.js";
import { channelDestination } from "../delivery/policy.js";
import {
  STOP_REASONS, computeKindValues, findKindCandidates, kindDecisionId, loadBookingFact, loadKindDecision,
  loadKindRunDetail, queueMessageId, templatedSettings, type BookingFact, type BookingLinkProvider, type KindRunDetail,
} from "./send.js";
import { currentRevision, usableStandingApproval } from "./store.js";

export interface TemplatedRunDeps {
  readonly db: ScopedDatabase; readonly clock: { now(): Date }; readonly maxCandidatesPerRun: number;
  readonly bookingLink?: BookingLinkProvider;
  readonly report?: (event: { tenantId: string; runId: string; bookingId: string; error: unknown }) => void;
  readonly dispatch: (command: ActionCommand) => Promise<ActionResult>;
}
export const kindRunId = followUpRunId;

export async function runTemplatedKind(
  deps: TemplatedRunDeps, tenantId: string,
  input: { readonly kind: TemplatedKind; readonly key: string; readonly requestedBy: string | null },
): Promise<KindRunDetail> {
  const { kind } = input;
  const runId = kindRunId(tenantId, input.key);
  const read = <T>(work: (tx: Transaction) => Promise<T>) => deps.db.tenant(tenantId, work);
  const now = () => new Date(deps.clock.now().getTime());
  const cmd = (action: string, key: string, type: "agent_run" | "agent_decision", id: string, payload: Record<string, unknown>) =>
    deps.dispatch(agentCommand(tenantId, action, key, type, id, payload));
  let plan: Awaited<ReturnType<typeof loadPlan>>;
  const loadPlan = (rem: number) => read(async (tx) => {
    const settings = templatedSettings(await loadControls(tx, tenantId, false, kind), kind);
    const revision = await currentRevision(tx, tenantId, kind);
    const approvalId = revision ? await usableStandingApproval(tx, tenantId, revision, now()) : null;
    const window = { timingHours: revision?.timing_hours ?? settings.timingHours, lookbackDays: settings.lookbackDays };
    const candidates = await findKindCandidates(tx, tenantId, kind, window, now(), rem, runId);
    return { settings, revision, approvalId, candidates };
  });

  return runAgentLoop<BookingFact, TemplatedSkipReason, KindRunDetail>({
    read, tenantId, runId, loadDetail: (tx) => loadKindRunDetail(tx, tenantId, runId, kind),
    beforeStart: async () => {
      if (kind === "appointment_reminder" && !deps.bookingLink &&
          (await read((tx) => currentRevision(tx, tenantId, kind)))?.variables.includes("booking_link"))
        throw new Conflict("Booking links are not set up on this server", { reason: "booking_link_unconfigured" });
    },
    start: async () => parseOrFail(kindRunOutputSchema, await cmd(KIND_RUN_START_ACTION, `agent:${kind}:start:${runId}`,
      "agent_run", runId, { runId, agentKind: kind, requestedBy: input.requestedBy, maxDecisions: deps.maxCandidatesPerRun })),
    loadCandidates: async (rem) => (plan = await loadPlan(rem)).candidates,
    itemKey: (c) => `agent:${kind}:item:${runId}:${c.bookingId}`,
    decidedElsewhere: async (c) => {
      const done = await read((tx) => loadKindDecision(tx, tenantId, kindDecisionId(tenantId, runId, c.bookingId)));
      return done && { stop: done.reason && STOP_REASONS.has(done.reason) ? (done.reason as TemplatedSkipReason) : null };
    },
    isStop: (r): r is TemplatedSkipReason => STOP_REASONS.has(r),
    breakConflict: ["plan_limit"],
    ignoreConflict: ["not_a_candidate", "already_queued", "values_changed", "destination_changed"],
    onError: (c, error) => deps.report?.({ tenantId, runId, bookingId: c.bookingId, error }),
    finish: (stopReason) => cmd(KIND_RUN_FINISH_ACTION, `agent:${kind}:finish:${runId}`, "agent_run", runId,
      { runId, agentKind: kind, stopReason }).then((res) => parseOrFail(kindRunOutputSchema, res)),
    async step(c, key) {
      const decisionId = kindDecisionId(tenantId, runId, c.bookingId);
      const ref = { decisionId, runId, agentKind: kind, bookingId: c.bookingId, contactId: c.contactId };
      const skip = async (reason: TemplatedSkipReason) =>
        parseOrFail(kindDecisionOutputSchema, await cmd(KIND_SKIP_ACTION, `${key}:skip`, "agent_decision", decisionId, { ...ref, reason }));
      if (!plan.revision || !plan.approvalId) { await skip("template_not_approved"); return null; }
      const computed = await read(async (tx) => {
        const booking = await loadBookingFact(tx, tenantId, c.bookingId, kind);
        return booking ? computeKindValues(tx, tenantId, kind, booking, plan.settings, (await deps.bookingLink?.(tx, tenantId)) ?? null) : null;
      });
      if (!computed) return null;
      const dest = channelDestination(plan.revision.channel, { normalized_email: computed.contact.email, e164_phone: computed.contact.phone });
      try {
        const d = parseOrFail(kindDecisionOutputSchema, await cmd(QUEUE_ACTIONS[kind], `${key}:queue`, "agent_decision", decisionId, {
          decisionId, runId, bookingId: c.bookingId, contactId: c.contactId, messageId: queueMessageId(tenantId, decisionId),
          templateRevisionId: plan.revision.id, standingApprovalId: plan.approvalId, values: computed.values,
          ...(dest ? { destination: dest } : {}),
        })).result;
        return d.reason && STOP_REASONS.has(d.reason) ? (d.reason as TemplatedSkipReason) : null;
      } catch (err) {
        if (err instanceof Conflict && err.details.reason === "template_not_approved") { await skip("template_not_approved"); return null; }
        throw err;
      }
    },
  });
}

export type { BookingFact };
