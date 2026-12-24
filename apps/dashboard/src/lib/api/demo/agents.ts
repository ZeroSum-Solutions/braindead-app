/** Demo inquiry follow-up agent (agents.md G-2..G-11): draft-only output via a fixed template. */
import * as C from "@zs/contracts";
import { formatDay } from "../../time";
import { runNotFound } from "../errors";
import { RUN_PAGE_SIZE, type CursorQuery, type WriteOptions } from "../types";
import { DEMO_AGENT, DEMO_BUSINESS, DEMO_FOLLOW_UP_SUBJECT, type DemoFollowUp } from "./seed";
import * as S from "./shared";

export type DemoActor = S.DemoActor;
export type DemoRole = S.DemoRole;
export interface DemoAgentControls {
  editAgentSettingsElsewhere(change?: Partial<C.FollowUpSettings>): C.FollowUpStatus;
  setGlobalAgentKill(killed: boolean): void;
  globalAgentKill(): boolean;
  setFollowUpModel(available: boolean): void;
  /** What the company's other agents spent today, so a demo can reach the shared budget (G-22). */
  setOtherAgentSpend(micros: number): void;
}
interface AgentCtx extends S.DemoCtx {
  contacts: Map<string, C.ContactRecord>; intakeItems: Map<string, C.IntakeItemRecord>;
  replies: Map<string, C.ReplyRecord>; seed: DemoFollowUp;
  suggestionSpend(now: Date): number;
  browserSpend(now: Date): number;
}
const MAX_CANDIDATES_PER_RUN = 5, COST_PER_DRAFT = 87, COST_CAP = 1_000_000;

export function createDemoAgents(ctx: AgentCtx) {
  const gate = S.createAgentGate(ctx, ctx.seed.settings, ctx.seed.revision, ctx.seed.updatedAt);
  let modelAvailable = true, otherSpend = 0;
  const runs = new Map(ctx.seed.runs.map((r) => [r.id, S.clone(r)]));
  const decisions: C.FollowUpDecision[] = S.clone(ctx.seed.decisions);
  const draftsSince = (fromMs: number, cid?: string) => decisions.filter((d) =>
    d.outcome === "drafted" && Date.parse(d.createdAt) > fromMs && (!cid || d.contactId === cid)).length;
  const costSpent = (now: Date) => draftsSince(now.getTime() - S.DAY_MS) * COST_PER_DRAFT;
  const companyBudget = (now: Date) => S.demoCompanyBudget(
    costSpent(now) + ctx.suggestionSpend(now) + ctx.browserSpend(now) + otherSpend);
  const blockedBy = (now: Date): C.FollowUpStopReason | null => {
    const { settings, killed, globalKilled } = gate.get();
    return S.firstBlock([
      [globalKilled, "global_killed"], [!settings.enabled, "disabled"], [killed !== null, "tenant_killed"],
      [S.inQuietHours(settings, now), "quiet_hours"],
      [draftsSince(now.getTime() - S.DAY_MS) >= settings.maxDraftsPerDay, "daily_cap"],
      [costSpent(now) >= COST_CAP, "cost_cap"],
      [companyBudget(now).spentMicros >= companyBudget(now).capMicros, "company_budget"],
    ]);
  };
  const status = (): C.FollowUpStatus => {
    const now = ctx.now(), reason = blockedBy(now), spent = costSpent(now);
    return {
      ...gate.statusBase(), canDraft: reason === null, blockedBy: reason, costSpentMicros: spent,
      costCapMicros: COST_CAP, costWarning: spent * 5 >= COST_CAP * 4, companyBudget: companyBudget(now),
    };
  };
  const candidates = (now: Date) => {
    const { settings } = gate.get();
    const [from, to] = [now.getTime() - settings.lookbackDays * S.DAY_MS, now.getTime() - settings.waitHours * S.HOUR_MS];
    const reqs = [...ctx.intakeItems.values()].filter((i) => i.contactId && (i.status === "new_contact" || i.status === "linked"));
    return reqs.filter((i) => {
      const at = Date.parse(i.createdAt);
      return at >= from && at <= to
        && !reqs.some((o) => o.contactId === i.contactId && o.createdAt > i.createdAt)
        && !decisions.some((d) => d.intakeItemId === i.id && d.outcome === "drafted")
        && ![...ctx.replies.values()].some((r) => r.contactId === i.contactId && r.status !== "discarded" && r.createdAt > i.createdAt);
    }).sort(S.oldestFirst((i) => i.createdAt)).slice(0, MAX_CANDIDATES_PER_RUN);
  };
  const skipReason = (contact: C.ContactRecord | undefined, now: Date): C.FollowUpSkipReason | null => {
    const { settings } = gate.get();
    if (!contact?.email) return "no_email";
    if (contact.consent.email?.status === "denied") return "consent_denied";
    return draftsSince(now.getTime() - settings.contactWindowHours * S.HOUR_MS, contact.id) >= settings.maxDraftsPerContact
      ? "contact_cap" : null;
  };
  const detail = (run: C.FollowUpRun): C.FollowUpRunDetail => S.clone({
    ...run, decisions: decisions.filter((d) => d.runId === run.id).sort(S.oldestFirst((d) => d.createdAt)),
  });
  return {
    getFollowUpStatus: async () => { await ctx.wait(); return status(); },
    updateFollowUpSettings: (input: C.UpdateFollowUpSettingsRequest, opts: WriteOptions) => S.runMutation(
      ctx, "agent.settings.update", input, opts, C.updateFollowUpSettingsRequestSchema,
      ({ expectedRevision, ...next }) => { gate.save(next, expectedRevision); return status(); }, true,
    ),
    killFollowUp: (input: C.KillFollowUpRequest, opts: WriteOptions) => S.runMutation(
      ctx, "agent.kill", input, opts, C.killFollowUpRequestSchema, (req) => { gate.kill(req.note); return status(); },
    ),
    resumeFollowUp: (opts: WriteOptions) => S.runMutation(
      ctx, "agent.resume", {}, opts, C.resumeFollowUpRequestSchema, () => { gate.resume(); return status(); }, true,
    ),
    startFollowUpRun: (opts: WriteOptions) => ctx.idempotent("agent.run.start", {}, opts, () => {
      if (!modelAvailable) throw S.notFound();
      ctx.parse(C.startFollowUpRunRequestSchema, {}); S.requireOwner(ctx.actor);
      const now = ctx.now(), startedAt = now.toISOString(), id = ctx.newId(), { settings } = gate.get();
      let stopReason = blockedBy(now);
      if (!stopReason) {
        for (const item of candidates(now)) {
          if (draftsSince(now.getTime() - S.DAY_MS) >= settings.maxDraftsPerDay) { stopReason = "daily_cap"; break; }
          const contact = ctx.contacts.get(item.contactId!), reason = skipReason(contact, now);
          const company = companyBudget(now);
          if (!reason && company.spentMicros + COST_PER_DRAFT > company.capMicros) { stopReason = "company_budget"; break; }
          let reply: C.ReplyRecord | null = null;
          if (!reason && contact) {
            const first = (contact.displayName ?? item.submitted.name).split(" ")[0];
            reply = S.makeReply({
              id: ctx.newId(), contactId: contact.id, subject: DEMO_FOLLOW_UP_SUBJECT,
              status: "draft", draftedBy: DEMO_AGENT, createdAt: startedAt,
              body: `Hi ${first}, thank you for your request on ${formatDay(item.createdAt, settings.timeZone, "long")}. `
                + `We would be glad to help. Reply to this email with any questions, or with a time that suits you.\n\n${DEMO_BUSINESS}`,
            });
            ctx.replies.set(reply.id, reply);
          }
          decisions.push({
            id: ctx.newId(), runId: id, intakeItemId: item.id, contactId: item.contactId!, outcome: reply ? "drafted" : "skipped",
            reason, replyId: reply?.id ?? null, approvalId: reply ? ctx.newId() : null, createdAt: startedAt,
          });
        }
      }
      const made = decisions.filter((d) => d.runId === id);
      const run = S.makeRun(id, "inquiry_followup", ctx.actor().userId, startedAt, startedAt, stopReason,
        made.length, made.filter((d) => d.outcome === "drafted").length);
      runs.set(id, run);
      return detail(run);
    }),
    async listFollowUpRuns(q: CursorQuery = {}) {
      await ctx.wait();
      const { limit } = ctx.parse(C.listFollowUpRunsQuerySchema, { limit: q.limit ?? RUN_PAGE_SIZE });
      const page = S.paginate([...runs.values()].sort(S.newestFirst((r) => r.startedAt)), limit, q.cursor);
      return { items: S.clone(page.items), nextCursor: page.nextCursor };
    },
    async getFollowUpRun(id: string) {
      await ctx.wait(); const run = S.uuidGet(runs, id); if (!run) throw runNotFound(); return detail(run);
    },
    editAgentSettingsElsewhere(change?: Partial<C.FollowUpSettings>) {
      const cur = gate.get().settings;
      gate.save({ ...cur, ...(change ?? { maxDraftsPerDay: Math.min(cur.maxDraftsPerDay + 5, 200) }) });
      return status();
    },
    setGlobalAgentKill: (v: boolean) => gate.setGlobal(v),
    globalAgentKill: () => gate.isGlobal(),
    setFollowUpModel(v: boolean) { modelAvailable = v; },
    setOtherAgentSpend(v: number) { otherSpend = v; },
    companyBudget,
  };
}
