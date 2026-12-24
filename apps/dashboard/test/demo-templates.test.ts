// Demo templated kinds (agents.md G-14, G-19, G-20, approvals.md A-15).
import { describe, expect, it } from "vitest";
import {
  agentKindStatusSchema, approveApprovalResponseSchema, templateStateSchema, templateSuggestionSchema,
  type CreateTemplateRevisionRequest,
} from "@zs/contracts";
import { isSettingsChanged } from "../src/lib/api/errors";
import { DEMO_OWNER } from "../src/lib/api/demo/seed";
import { type DemoWithClock, expectFail, expectFails, failure, FB, makeDemo, mkKeys, NF, NY } from "./fixture-kit";

const [adapter, key] = [() => makeDemo(new Date("2026-10-21T19:00:00.000Z")), mkKeys("tpl")];
const [REM, REV] = ["appointment_reminder" as const, "review_request" as const];
const REM_VARS = ["booking_link", "booking_start_local", "business_name", "customer_first_name"];
const REV_VARS = ["booking_start_local", "business_name", "customer_first_name", "review_link"];
const wording = (patch: Partial<CreateTemplateRevisionRequest> = {}): CreateTemplateRevisionRequest => ({
  expectedRevision: 0, channel: "email", subject: "See you soon at {business_name}",
  body: "Hi {customer_first_name}, your appointment is {booking_start_local}. Change it at {booking_link}.", timingHours: 24, ...patch,
});
const settingsOf = async (api: DemoWithClock, kind: typeof REM | typeof REV) => {
  const s = await api.getAgentKindStatus(kind);
  return { ...s.settings, expectedRevision: s.revision };
};

describe("demo adapter: message templates & kind settings", () => {
  it("creates deterministic unapproved revisions, approves/supersedes (A-15), validates, replays, and blocks staff", async () => {
    const api = adapter(), rem = templateStateSchema.parse(await api.getTemplate(REM)), rev = await api.getTemplate(REV);
    const revCreate = (p?: Partial<CreateTemplateRevisionRequest>, k = key()) => api.createTemplateRevision(REM, wording(p), k);
    expect([rem, rev]).toMatchObject([
      { agentKind: REM, purpose: "transactional", currentRevision: 0, revisions: [], variables: REM_VARS },
      { purpose: "marketing", variables: REV_VARS }]);
    expect(rev.templateId).not.toBe(rem.templateId);
    const state = templateStateSchema.parse(await revCreate()), first = state.revisions[0]!;
    expect([first, await api.getTemplate(REM)]).toMatchObject([{ revision: 1, current: true, approved: false, standing: null,
      purpose: "transactional", createdBy: DEMO_OWNER.userId, variables: REM_VARS,
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/) }, state]);
    const ans = approveApprovalResponseSchema.parse(
      await api.approveTemplate(REM, { revision: 1, contentDigest: first.contentDigest }, key()));
    expect([ans.approval.result, (await api.getTemplate(REM)).revisions[0]]).toMatchObject([
      { status: "approved", actionType: "template.standing.grant", decidedBy: DEMO_OWNER.userId },
      { approved: true, standing: { standing: "approved", sends: 0, expiresAt: "2026-11-20T19:00:00.000Z" } }]);
    const next = await revCreate({ expectedRevision: 1, timingHours: 6 });
    expect([next.revisions.map((i) => [i.revision, i.current, i.approved, i.standing?.standing ?? null]),
      next.revisions[0]!.contentDigest === first.contentDigest])
      .toEqual([[[2, true, false, null], [1, false, false, "revoked"]], false]);
    await expectFails([[api.approveTemplate(REM, { revision: 1, contentDigest: first.contentDigest }, key()),
      { kind: "conflict", reason: "template_superseded" }],
    [api.approveTemplate(REM, { revision: 2, contentDigest: first.contentDigest }, key()),
      { kind: "conflict", reason: "template_changed" }],
    [api.approveTemplate(REM, { revision: 9, contentDigest: first.contentDigest }, key()), NF]]);
    const body = wording({ body: "Thanks {customer_first_name}: {review_link}" });
    const [one, two] = await Promise.all([
      adapter().createTemplateRevision(REV, body, key()), adapter().createTemplateRevision(REV, body, key())]);
    expect([two.revisions[0]!.contentDigest, two.revisions[0]!.id]).toEqual([one.revisions[0]!.contentDigest, one.revisions[0]!.id]);

    const vApi = adapter();
    await expectFails([{ body: "Review us at {review_link}" }, { subject: null }, { timingHours: 169 }].map((patch) =>
      [vApi.createTemplateRevision(REM, wording(patch), key()), { kind: "validation", status: 400 }] as const));
    const rApi = adapter(), once = key(), created = await rApi.createTemplateRevision(REM, wording(), once);
    expect(await rApi.createTemplateRevision(REM, wording(), once)).toEqual(created);
    await expectFail(rApi.createTemplateRevision(REM, wording({ timingHours: 2 }), once), { reason: "idempotency_key_reused" });
    expect(rApi.writeLog().filter((w) => w.operation === "template.revision.create").map((w) => w.outcome))
      .toEqual(["applied", "replayed", "rejected"]);
    await expectFail(rApi.createTemplateRevision(REM, wording({ body: "Hi {customer_first_name}" }), key()),
      { kind: "conflict", reason: "stale_revision", details: { currentRevision: 1 } });
    const email = templateSuggestionSchema.parse(await rApi.suggestTemplate(REV, { channel: "email" }, key()));
    expect([/\w/.test(email.subject ?? ""), email.variables.every((n) => REV_VARS.includes(n)),
      (await rApi.suggestTemplate(REM, { channel: "sms" }, key())).subject]).toEqual([true, true, null]);
    rApi.setTemplateSuggestions(false);
    await expectFail(rApi.suggestTemplate(REV, { channel: "email" }, key()), { ...NF, status: 404 });
    rApi.actAs("staff");
    await expectFails([[rApi.getTemplate(REM), { ...FB, status: 403 }],
      [rApi.createTemplateRevision(REM, wording({ expectedRevision: 1 }), key()), { ...FB, status: 403 }],
      [rApi.approveTemplate(REM, { revision: 1, contentDigest: created.revisions[0]!.contentDigest }, key()), { ...FB, status: 403 }]]);
    expect(agentKindStatusSchema.parse(await rApi.getAgentKindStatus(REM)).settings.enabled).toBe(false);
  });

  it("shares one company budget between follow-ups and suggestions (G-22)", async () => {
    const api = adapter(), cap = 1_000_000, ask = () => api.suggestTemplate(REM, { channel: "email" }, key());
    const figures = async () => [(await api.getFollowUpStatus()).companyBudget, (await api.getAgentKindStatus(REV)).companyBudget];
    const before = (await api.getFollowUpStatus()).companyBudget!.spentMicros;
    await ask();
    const after = { spentMicros: before + 87, capMicros: cap, warning: false };
    expect(await figures()).toEqual([after, after]);
    const drafting = adapter(); await drafting.startFollowUpRun(key());
    expect((await drafting.getAgentKindStatus(REV)).companyBudget!.spentMicros).toBe(before + 87);
    api.setOtherAgentSpend(cap - before - 87 - 86);
    const refused = await failure(ask());
    expect(refused).toMatchObject({ kind: "conflict", reason: "company_budget",
      message: "Your agents together reached the company's daily limit for the writing service. Try again later." });
    expect((await api.getFollowUpStatus()).blockedBy).toBeNull();
    const run = await api.startFollowUpRun(key());
    expect(run).toMatchObject({ status: "stopped", stopReason: "company_budget", drafted: 0 });
    api.setOtherAgentSpend(cap);
    expect(await api.getFollowUpStatus()).toMatchObject({ canDraft: false, blockedBy: "company_budget", companyBudget: { warning: true } });
    const { settings, revision } = await api.getAgentKindStatus(REM);
    const reminders = await api.updateAgentKindSettings(REM, { ...settings, enabled: true, maxCostMicrosPerDay: 87, expectedRevision: revision }, key());
    expect(reminders).toMatchObject({ canRun: true, blockedBy: null });
    // The kind's own limit gives the reason when both refuse.
    for (const spent of [cap, 0]) {
      api.setOtherAgentSpend(spent); await expectFail(ask(), { kind: "conflict", reason: "cost_cap",
        message: "This agent's daily limit for the writing service is used up or set to zero." });
    }
  });

  it("toggles kind settings with revision checks, requires https reviewUrl, blocks staff, and runs/kills", async () => {
    const api = adapter(), status = agentKindStatusSchema.parse(await api.getAgentKindStatus(REV));
    const rInput = await settingsOf(api, REV), reviewUrl = "https://g.page/r/halden/review";
    expect(status).toMatchObject({ agentKind: REV, revision: 0, canRun: false, blockedBy: "disabled",
      settings: { enabled: false, timeZone: NY, config: { timingHours: 24, maxSendsPerDay: 20 } } });
    await expectFails([[api.updateAgentKindSettings(REV, { ...rInput, enabled: true }, key()), { kind: "validation", status: 400 }],
      [api.updateAgentKindSettings(REV, { ...rInput, config: { ...rInput.config, reviewUrl: "http://x.example" } }, key()),
        { kind: "validation" }]]);
    const linked = await api.updateAgentKindSettings(REV, { ...rInput, config: { ...rInput.config, reviewUrl } }, key());
    expect([await api.updateAgentKindSettings(REV, { ...linked.settings, expectedRevision: linked.revision, enabled: true }, key()),
      await api.startKindRun(REM, key())]).toMatchObject([
      { revision: 2, settings: { enabled: true, config: { reviewUrl } } },
      { agent: REM, status: "stopped", stopReason: "disabled", decisions: [] }]);
    const aInput = await settingsOf(api, REM);
    expect(await api.updateAgentKindSettings(REM, { ...aInput, enabled: true }, key()))
      .toMatchObject({ revision: 1, canRun: true, blockedBy: null, settings: { enabled: true } });
    expect(isSettingsChanged(await failure(api.updateAgentKindSettings(REM, { ...aInput, enabled: false }, key())))).toBe(true);
    expect(await api.startKindRun(REM, key())).toMatchObject({ status: "completed", stopReason: null, requestedBy: DEMO_OWNER.userId });
    api.actAs("staff");
    await expectFails([[api.updateAgentKindSettings(REM, { ...aInput, enabled: true }, key()), FB], [api.startKindRun(REM, key()), FB]]);
    api.actAs("owner");
    api.setGlobalAgentKill(true);
    expect(await api.getAgentKindStatus(REM)).toMatchObject({ globalKilled: true, canRun: false, blockedBy: "global_killed" });
  });
});
