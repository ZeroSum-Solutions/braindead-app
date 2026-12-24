/** Demo templated agent kinds (appointment reminders and review requests). */
import * as C from "@zs/contracts";
import type { z } from "zod";
import { demoError } from "../errors";
import type { KindRunDetail, WriteOptions } from "../types";
import * as S from "./shared";

export interface DemoTemplateControls {
  setTemplateSuggestions(available: boolean): void;
  writeTemplateElsewhere(kind: C.TemplatedKind, body?: string): C.TemplateState;
}
const TEMPLATE_IDS: Record<C.TemplatedKind, string> = {
  appointment_reminder: "7d3e9a1c-2b4f-4c6d-8e1f-00000000a001", review_request: "7d3e9a1c-2b4f-4c6d-8e1f-00000000a002",
};
const STANDING_MINUTES = 43_200, SUGGESTION_COST_MICROS = 87;
interface StoredRev extends Omit<C.TemplateRevision, "current" | "approved" | "standing"> {
  standing: { approvalId: string; standing: "approved" | "revoked"; expiresAt: string; sends: number } | null;
}
interface KindState {
  settings: C.AgentKindSettings; revision: number; updatedAt: string | null; revisions: StoredRev[]; suggestions: string[];
}

/** Deterministic 64-hex digest via eight FNV-1a lanes (works without Web Crypto on plain HTTP). */
export function demoDigest(text: string): string {
  let out = "";
  for (let lane = 0; lane < 8; lane += 1) {
    let hash = (0x811c9dc5 ^ Math.imul(lane + 1, 0x9e3779b1)) >>> 0;
    for (let i = 0; i < text.length; i += 1) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
const SUGGESTIONS: Record<C.TemplatedKind, Record<C.DeliveryChannel, { subject: string | null; body: string }>> = {
  appointment_reminder: {
    email: { subject: "Your appointment with {business_name}",
      body: "Hi {customer_first_name},\n\nThis is a reminder of your appointment on {booking_start_local}. "
        + "If you need to change it, you can pick a new time here: {booking_link}\n\nSee you soon,\n{business_name}" },
    sms: { subject: null,
      body: "Hi {customer_first_name}, a reminder of your appointment with {business_name} on {booking_start_local}. "
        + "To change it: {booking_link}" },
  },
  review_request: {
    email: { subject: "How was your visit to {business_name}?",
      body: "Hi {customer_first_name},\n\nThank you for visiting us on {booking_start_local}. "
        + "If you have a minute, we would be grateful for a short review: {review_link}\n\nThank you,\n{business_name}" },
    sms: { subject: null,
      body: "Hi {customer_first_name}, thanks for visiting {business_name}. Would you leave us a short review? {review_link}" },
  },
};

export function createDemoTemplates(ctx: S.DemoCtx & { globalKilled(): boolean; companyBudget(now: Date): C.CompanyBudget }) {
  const fresh = (k: C.TemplatedKind): KindState => ({
    settings: { ...C.defaultAgentKindSettings(k), timeZone: S.DEMO_ZONE }, revision: 0, updatedAt: null, revisions: [], suggestions: [],
  });
  const kinds: Record<C.TemplatedKind, KindState> = {
    appointment_reminder: fresh("appointment_reminder"), review_request: fresh("review_request"),
  };
  let suggestionsOn = true;
  const kindOf = (raw: unknown) => {
    const p = C.templatedKindSchema.safeParse(raw); if (!p.success) throw S.notFound(); return p.data;
  };
  const currentOf = (s: KindState) => s.revisions.at(-1) ?? null;
  const spentOn = (s: KindState, now: Date) =>
    s.suggestions.filter((at) => Date.parse(at) > now.getTime() - S.DAY_MS).length * SUGGESTION_COST_MICROS;
  const costMeta = (s: KindState, now: Date) => {
    const spent = spentOn(s, now);
    const cap = s.settings.maxCostMicrosPerDay;
    return { costSpentMicros: spent, costCapMicros: cap, costWarning: cap > 0 && spent * 5 >= cap * 4 };
  };
  const blockedBy = (s: KindState, now: Date): C.FollowUpStopReason | null => S.firstBlock([
    [ctx.globalKilled(), "global_killed"], [!s.settings.enabled, "disabled"], [S.inQuietHours(s.settings, now), "quiet_hours"],
  ]);
  const withKind = <Sch extends z.ZodType, R>(
    op: string, rawKind: unknown, input: unknown, opts: WriteOptions, schema: Sch, fn: (k: C.TemplatedKind, req: z.output<Sch>) => R,
  ) => ctx.idempotent(op, { agentKind: rawKind, ...(input as object) }, opts, () => {
    const kind = kindOf(rawKind), req = ctx.parse(schema, input); S.requireOwner(ctx.actor); return fn(kind, req);
  });
  function view(kind: C.TemplatedKind): C.TemplateState {
    const state = kinds[kind], now = ctx.now().getTime(), current = currentOf(state);
    const revisions = [...state.revisions].reverse().slice(0, C.TEMPLATE_REVISIONS_SHOWN).map((stored): C.TemplateRevision => {
      const standing: C.TemplateRevision["standing"] = stored.standing && {
        ...stored.standing,
        standing: stored.standing.standing === "approved" && Date.parse(stored.standing.expiresAt) <= now
          ? "expired" : stored.standing.standing,
      };
      const isCurrent = stored === current;
      return { ...S.clone(stored), standing, current: isCurrent, approved: isCurrent && standing?.standing === "approved" };
    });
    return {
      agentKind: kind, templateId: TEMPLATE_IDS[kind], purpose: C.TEMPLATE_PURPOSES[kind],
      variables: [...C.TEMPLATE_VARIABLES[kind]], currentRevision: current?.revision ?? 0, revisions,
    };
  }
  const status = (kind: C.TemplatedKind): C.AgentKindStatus => {
    const state = kinds[kind], now = ctx.now(), reason = blockedBy(state, now);
    return {
      agentKind: kind, settings: S.clone(state.settings), revision: state.revision, updatedAt: state.updatedAt,
      killed: null, globalKilled: ctx.globalKilled(), canRun: reason === null, blockedBy: reason, ...costMeta(state, now),
      companyBudget: ctx.companyBudget(now),
    };
  };
  const writeRevision = (
    kind: C.TemplatedKind, d: { channel: C.DeliveryChannel; subject: string | null; body: string; timingHours: number },
  ) => {
    const state = kinds[kind], prev = currentOf(state);
    const c = C.parseTemplateDraft(kind, { channel: d.channel, subject: d.subject, body: d.body, timingHours: d.timingHours });
    if (prev?.standing?.standing === "approved") prev.standing = { ...prev.standing, standing: "revoked" };
    state.revisions.push({
      id: ctx.newId(), revision: (prev?.revision ?? 0) + 1, channel: c.channel, purpose: c.purpose, subject: c.subject,
      body: c.body, variables: [...c.variables], timingHours: c.timingHours,
      contentDigest: demoDigest(JSON.stringify([kind, c.channel, c.purpose, c.subject, c.body, c.variables, c.timingHours])),
      createdBy: ctx.actor().userId, createdAt: ctx.now().toISOString(), standing: null, pendingApprovalId: null,
    });
  };
  return {
    getAgentKindStatus: async (rawKind: C.TemplatedKind) => { await ctx.wait(); return status(kindOf(rawKind)); },
    updateAgentKindSettings: (rawKind: C.TemplatedKind, input: C.UpdateAgentKindSettingsRequest, opts: WriteOptions) => withKind(
      "agent.kind.settings.update", rawKind, input, opts, C.updateAgentKindSettingsRequestSchema, (kind, req) => {
        const config = ctx.parse(C.agentKindConfigSchemas[kind], req.config) as C.AgentKindSettings["config"];
        if (req.enabled && kind === "review_request" && !config.reviewUrl) throw demoError("ValidationFailed");
        const state = kinds[kind]; S.checkRevision(state.revision, req.expectedRevision);
        const { expectedRevision: _e, ...settings } = req;
        state.settings = { ...settings, config }; state.revision += 1; state.updatedAt = ctx.now().toISOString();
        return status(kind);
      }),
    getTemplate: async (rawKind: C.TemplatedKind) => {
      await ctx.wait(); const kind = kindOf(rawKind); S.requireOwner(ctx.actor); return view(kind);
    },
    createTemplateRevision: (rawKind: C.TemplatedKind, input: C.CreateTemplateRevisionRequest, opts: WriteOptions) => withKind(
      "template.revision.create", rawKind, input, opts, C.createTemplateRevisionRequestSchema, (kind, req) => {
        try { C.parseTemplateDraft(kind, { channel: req.channel, subject: req.subject, body: req.body, timingHours: req.timingHours }); }
        catch (err) { if (err instanceof C.ValidationFailed) throw demoError("ValidationFailed"); throw err; }
        S.checkRevision(currentOf(kinds[kind])?.revision ?? 0, req.expectedRevision);
        writeRevision(kind, req); return view(kind);
      }),
    approveTemplate: (rawKind: C.TemplatedKind, input: C.ApproveTemplateRequest, opts: WriteOptions) => withKind(
      "template.approve", rawKind, input, opts, C.approveTemplateRequestSchema, (kind, req): C.ApproveApprovalResponse => {
        const state = kinds[kind], stored = state.revisions.find((r) => r.revision === req.revision);
        if (!stored) throw S.notFound();
        if (stored.contentDigest !== req.contentDigest) throw S.conflict("template_changed");
        if (stored !== currentOf(state)) throw S.conflict("template_superseded");
        const now = ctx.now(), at = now.toISOString(), expiresAt = S.isoAt(now, (req.expiresInMinutes ?? STANDING_MINUTES) * S.MIN_MS);
        const approvalId = ctx.newId(), executionId = ctx.newId();
        stored.standing = { approvalId, standing: "approved", expiresAt, sends: 0 };
        const payload = { templateId: TEMPLATE_IDS[kind], revision: stored.revision, contentDigest: stored.contentDigest };
        const label = kind === "appointment_reminder" ? "appointment reminder" : "review request";
        const approval = S.makeApproval({
          id: approvalId, actionType: C.TEMPLATE_STANDING_GRANT_ACTION,
          target: { tenantId: S.DEMO_TENANT_ID, type: "message_template_revision", id: stored.id }, payload,
          summary: `Send the ${label} wording, revision ${stored.revision}`,
          status: "approved", standing: "approved", requestedBy: ctx.actor().userId, requestedAt: at, expiresAt,
          decidedBy: ctx.actor().userId, decidedAt: at, executedActionId: executionId,
        });
        return { approval: { actionId: ctx.newId(), result: approval }, execution: { actionId: executionId, result: payload } };
      }),
    async suggestTemplate(rawKind: C.TemplatedKind, input: C.SuggestTemplateRequest, opts: WriteOptions) {
      if (!suggestionsOn) { await ctx.wait(); throw S.notFound(); }
      return withKind("template.suggest", rawKind, input, opts, C.suggestTemplateRequestSchema, (kind, req): C.TemplateSuggestion => {
        const state = kinds[kind], now = ctx.now(), company = ctx.companyBudget(now);
        if (spentOn(state, now) + SUGGESTION_COST_MICROS > state.settings.maxCostMicrosPerDay) throw S.conflict("cost_cap");
        if (company.spentMicros + SUGGESTION_COST_MICROS > company.capMicros) throw S.conflict("company_budget");
        state.suggestions.push(now.toISOString());
        const { subject, body } = SUGGESTIONS[kind][req.channel];
        return {
          agentKind: kind, channel: req.channel, subject, body,
          variables: [...new Set([...C.templatePlaceholders(body), ...C.templatePlaceholders(subject ?? "")])].sort(),
          ...costMeta(state, now),
        };
      });
    },
    startKindRun: (rawKind: C.TemplatedKind, opts: WriteOptions) => withKind(
      "agent.kind.run.start", rawKind, {}, opts, C.startFollowUpRunRequestSchema, (kind): KindRunDetail => {
        const now = ctx.now(), at = now.toISOString();
        return { ...S.makeRun(ctx.newId(), kind, ctx.actor().userId, at, at, blockedBy(kinds[kind], now)), decisions: [] };
      }),
    setTemplateSuggestions(v: boolean) { suggestionsOn = v; },
    suggestionSpend: (now: Date) => Object.values(kinds).reduce((sum, s) => sum + spentOn(s, now), 0),
    hasUsableApproval: (kind: C.TemplatedKind) => view(kind).revisions.some((r) => r.current && r.approved),
    seedWording(
      kind: C.TemplatedKind, draft: { channel: C.DeliveryChannel; subject: string | null; body: string; timingHours: number },
    ) { if (kinds[kind].revisions.length > 0) return null; writeRevision(kind, draft); return TEMPLATE_IDS[kind]; },
    writeTemplateElsewhere(kind: C.TemplatedKind, body = "Hi {customer_first_name}, see you soon at {business_name}.") {
      const cur = currentOf(kinds[kind]);
      writeRevision(kind, {
        channel: cur?.channel ?? "email", subject: cur ? cur.subject : "A note from {business_name}",
        body, timingHours: cur?.timingHours ?? 24,
      });
      return view(kind);
    },
  };
}
