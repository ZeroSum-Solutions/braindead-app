// Self-sign-up allowances (plans.md PL-27, PL-28): free limits, AI drafts, races, upgrade, dunning, cancel, grants, RLS.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CANCEL_BOOKING_ACTION, FREE_PLAN_LIMITS, MESSAGE_SEND_REQUESTED, PLAN_CATALOG, planModelCapMicros, TESTER_GRANT,
  type ActionCommand, type AgentKind,
} from "@zs/contracts";
import { createDispatcher, dueFollowUpTenants, dueKindTenants, markSelfSignup, setPlanGrant, type ActionHandler } from "../../src/index.js";
import { reserveModelCall } from "../../src/agents/cost.js";
import { createPlanHarness, DAY, enableKind, invite, planLimit, stripeId, type PlanHarness } from "./helpers.js";
import { unix } from "./plan-helpers.js";

let p: PlanHarness;
beforeAll(async () => { p = await createPlanHarness(); });
afterEach(async () => { await p.reset(); });
afterAll(async () => { await p?.close(); });

const signUp = async () => {
  const tid = await p.b.tenant();
  await p.b.h.service((tx) => markSelfSignup(tx, { tenantId: tid, now: p.b.now() }));
  return tid;
};
const queueEmail: ActionHandler = {
  resolveTarget: async (_tx, t) => t,
  handle: async ({ command: c }) => ({ result: { queued: true }, event: { type: MESSAGE_SEND_REQUESTED, payload: {
    messageId: randomUUID(), contactId: c.target.id, channel: (c.payload as { channel: string }).channel,
    purpose: "transactional", subject: "Your visit", body: "See you soon.",
  } } }),
};
const dispatchEmail = createDispatcher({ "inbox.reply.send": queueEmail, [CANCEL_BOOKING_ACTION]: queueEmail });
const sendEmail = async (tid: string, actionType = "inbox.reply.send", channel = "email") => {
  const actorId = await p.b.owner(tid), cmd: ActionCommand = { actionType, payload: { channel },
    target: { tenantId: tid, id: randomUUID(), type: "test_message" }, approvalReference: { tenantId: tid, id: randomUUID() },
    idempotencyKey: randomUUID() };
  return dispatchEmail({ tenantId: tid, actor: { id: actorId, tenantId: tid }, db: p.b.h.database.db, clock: p.b.h.clock,
    generateId: randomUUID, config: {}, resolveApproval: async () => ({
      tenantId: tid, actorId, actionType, target: cmd.target, payload: cmd.payload, approvalReference: cmd.approvalReference }) }, cmd);
};
const emailsUsed = async (tid: string) => (await p.b.row<{ n: number }>(
  "SELECT count(*)::int AS n FROM outbox WHERE tenant_id=$1 AND event_type=$2 AND payload->>'channel'='email'",
  [tid, MESSAGE_SEND_REQUESTED])).n;
const reserve = (tid: string, costMicros: number, kind: AgentKind = "appointment_reminder") =>
  p.b.h.database.db.tenant(tid, (tx) => reserveModelCall(tx, tid, {
    callKeyBase: `test:${randomUUID()}`, runId: null, kind, subjectId: randomUUID(), lane: "no_personal_data", model: "fake-model",
  }, { inputTokens: 1, outputTokens: 1, costMicros }, () => p.b.now()));
const lapseNow = (tid: string) => async (tx: Parameters<Parameters<PlanHarness["b"]["h"]["service"]>[0]>[0]) =>
  tx.query("UPDATE tenant_plans SET read_only_after=$2 WHERE tenant_id=$1", [tid, p.b.plus(-1)]);

describe("self-signed-up free allowances (PL-27)", () => {
  it("grants free limits idempotently and permits templated agents and small model calls", async () => {
    const tid = await signUp();
    expect(await p.view(tid)).toMatchObject({ status: "none", plan: null, readOnly: false, limits: FREE_PLAN_LIMITS });
    await p.b.h.service((tx) => markSelfSignup(tx, { tenantId: tid, now: p.b.now() }));
    expect(await p.b.row("SELECT free_tier FROM tenant_plans WHERE tenant_id=$1", [tid])).toMatchObject({ free_tier: true });
    await expect(p.gate(tid, "agent.kind.settings.update", enableKind("appointment_reminder"))).resolves.toBeUndefined();
    await expect(p.gate(tid, "agent.kind.settings.update", { ...enableKind("inquiry_followup"), enabled: false }))
      .resolves.toBeUndefined();
    expect(await reserve(tid, 10_000)).toMatchObject({ status: "reserved", capMicros: planModelCapMicros(FREE_PLAN_LIMITS) });
    await expect(sendEmail(tid)).resolves.toBeDefined();
  });

  it("refuses at seats, resources, connections, tokens, model agents, budget, and emails", async () => {
    const tid = await signUp(), s = await p.planSession(tid);
    await expect(invite(s)).rejects.toMatchObject(planLimit("seats", 1, 1));
    await expect(p.gate(tid, "tenant.template.apply")).resolves.toBeUndefined();
    await p.b.svc(`INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,
      buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
      VALUES ($1,$2,'Chair','UTC','[]'::jsonb,'[]'::jsonb,30,30,0,0,0,43200)`, [tid, randomUUID()]);
    await expect(p.gate(tid, "tenant.template.apply")).rejects.toMatchObject(planLimit("bookableResources", 1));
    await expect(p.gate(tid, "connection.connect")).resolves.toBeUndefined();
    await p.seedConnection(tid);
    await expect(p.gate(tid, "connection.connect")).rejects.toMatchObject(planLimit("managedConnections", 1));
    await expect(p.createToken(tid)).resolves.toBeDefined();
    await expect(p.createToken(tid)).rejects.toMatchObject(planLimit("automationTokens", 1, 1));
    for (const [act, pay] of [["agent.kind.settings.update", enableKind("inquiry_followup")], ["agent.settings.update", { enabled: true }],
      ["agent.run.start", { runId: randomUUID() }], ["agent.resume", {}], ["agent.kind.resume", { agentKind: "inquiry_followup" }],
    ] as const) await expect(p.gate(tid, act, pay), act).rejects.toMatchObject(planLimit("modelAgents", 0));
    await expect(p.gate(tid, "agent.kind.resume", { agentKind: "appointment_reminder" })).resolves.toBeUndefined();
    const cap = planModelCapMicros(FREE_PLAN_LIMITS);
    expect([await reserve(tid, cap - 1), await reserve(tid, 2)])
      .toMatchObject([{ status: "reserved" }, { status: "cost_cap", capMicros: cap }]);
    for (let i = 0; i < FREE_PLAN_LIMITS.emailsPerMonth; i += 1) await sendEmail(tid);
    await expect(sendEmail(tid)).rejects.toMatchObject(planLimit("emailsPerMonth", 100, 100));
    expect(await emailsUsed(tid)).toBe(100);
    await expect(sendEmail(tid, "inbox.reply.send", "sms")).resolves.toBeDefined();
    await expect(sendEmail(tid, CANCEL_BOOKING_ACTION)).resolves.toBeDefined();
    expect(await emailsUsed(tid)).toBe(101);
    p.b.adv(30 * DAY); await expect(sendEmail(tid)).resolves.toBeDefined();
  });

  it("allows one winner on concurrent last-slot email sends and handles upgrade/dunning/cancel", async () => {
    const rt = await signUp();
    for (let i = 0; i < FREE_PLAN_LIMITS.emailsPerMonth - 1; i += 1) await sendEmail(rt);
    const res = await Promise.allSettled([sendEmail(rt), sendEmail(rt)]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.find((r) => r.status === "rejected"))
      .toMatchObject({ reason: { details: { reason: "plan_limit", resource: "emailsPerMonth" } } });
    expect(await emailsUsed(rt)).toBe(100);

    const tid = await signUp(), s = await p.planSession(tid);
    await expect(invite(s)).rejects.toMatchObject(planLimit("seats", 1));
    const { sub } = await p.subscribe(tid, { plan: "studio", status: "active" });
    expect(await s.getBillingPlan())
      .toMatchObject({ plan: "studio", status: "active", readOnly: false, limits: PLAN_CATALOG.studio.limits });
    await expect(invite(s)).resolves.toBeDefined();
    await expect(p.gate(tid, "agent.kind.settings.update", enableKind("inquiry_followup"))).resolves.toBeUndefined();
    expect(await reserve(tid, planModelCapMicros(FREE_PLAN_LIMITS) + 1)).toMatchObject({ status: "reserved" });
    p.fake.subscriptions.set(sub.id, { ...sub, status: "past_due" });
    await p.failInv(sub, stripeId("in"));
    expect(await s.getBillingPlan()).toMatchObject({ status: "past_due", readOnly: false, limits: PLAN_CATALOG.studio.limits });
    p.b.adv(8 * DAY);
    expect(await s.getBillingPlan()).toMatchObject({ status: "past_due", readOnly: false, limits: FREE_PLAN_LIMITS });
    await expect(p.gate(tid, "booking.create")).resolves.toBeUndefined();
    await expect(invite(s)).rejects.toMatchObject(planLimit("seats", 1));
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect(await s.getBillingPlan()).toMatchObject({ status: "canceled", readOnly: false, limits: FREE_PLAN_LIMITS });
    await expect(p.gate(tid, "booking.create")).resolves.toBeUndefined();
    await expect(p.gate(tid, "agent.run.start", {})).rejects.toMatchObject(planLimit("modelAgents", 0));

    const op = await p.b.tenant(), { sub: opSub } = await p.subscribe(op, { plan: "studio", status: "active" });
    await p.setSub(opSub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect([await p.view(op), await reserve(op, 1)])
      .toMatchObject([{ status: "canceled", readOnly: true }, { status: "cost_cap", capMicros: 0 }]);
  });
});

const DRAFT_ACTIONS = [["agent.settings.update", { enabled: true }], ["agent.kind.settings.update", enableKind("inquiry_followup")],
  ["agent.run.start", {}], ["agent.followup.draft", {}], ["agent.resume", {}], ["agent.kind.resume", { agentKind: "inquiry_followup" }],
] as const;
const expectDrafts = async (tid: string, allowed: boolean) => {
  for (const [act, pay] of DRAFT_ACTIONS) {
    if (allowed) await expect(p.gate(tid, act, pay), act).resolves.toBeUndefined();
    else await expect(p.gate(tid, act, pay), act).rejects.toMatchObject(planLimit("modelAgents", 0));
  }
  const cap = allowed ? planModelCapMicros(PLAN_CATALOG.solo.limits) : 0;
  expect(await reserve(tid, 1, "inquiry_followup")).toMatchObject({ status: allowed ? "reserved" : "cost_cap", capMicros: cap });
};
describe("who may get an AI draft after a sign-up (PL-28)", () => {
  it("denies Free, allows a Solo trial, and goes back to Free when the owner cancels it", async () => {
    const tid = await signUp();
    await expectDrafts(tid, false);
    const { sub } = await p.subscribe(tid, { plan: "solo", status: "trialing" });
    expect(await p.view(tid)).toMatchObject({ plan: "solo", status: "trialing", limits: PLAN_CATALOG.solo.limits });
    await expectDrafts(tid, true);
    await p.setAgent(tid, "inquiry_followup", { enabled: true, budget: 5_000_000 }); // an owner's own cap never lifts Solo's $1 a day
    await expectDrafts(tid, true);
    expect(await reserve(tid, 1_000_000, "inquiry_followup")).toMatchObject({ status: "cost_cap", capMicros: 1_000_000 });
    // Stripe's flag, or a date: only one at or before the trial's end means that nothing is charged.
    const ends = unix(p.b.plus(14 * DAY));
    for (const [change, cancels] of [[{ trial_end: ends, cancel_at: ends + 1 }, false], [{ trial_end: ends, cancel_at: ends }, true],
      [{ trial_end: ends, cancel_at: null }, false], [{ cancel_at_period_end: true }, true]] as const) {
      await p.setSub(sub, "trialing", "customer.subscription.updated", change);
      expect(await p.view(tid), JSON.stringify(change)).toMatchObject({ cancelAtPeriodEnd: cancels });
    }
    await expectDrafts(tid, true);
    p.b.adv(14 * DAY);
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect(await p.view(tid)).toMatchObject({ status: "canceled", readOnly: false, limits: FREE_PLAN_LIMITS });
    await expectDrafts(tid, false);
  });

  it("keeps drafting for the 7 days after a trial's first charge fails, then goes back to Free", async () => {
    const tid = await signUp(), { sub } = await p.subscribe(tid, { plan: "solo", status: "trialing" });
    p.b.adv(14 * DAY);
    p.fake.subscriptions.set(sub.id, { ...sub, status: "past_due" });
    await p.failInv(sub, stripeId("in"));
    p.b.adv(7 * DAY - 1_000); await expectDrafts(tid, true);
    p.b.adv(1_000); await expectDrafts(tid, false);
    expect(await p.view(tid)).toMatchObject({ status: "past_due", readOnly: false, limits: FREE_PLAN_LIMITS });
  });

  it("goes back to Free at once when Stripe pauses the subscription, and allows a paid Solo plan", async () => {
    const tid = await signUp(), { sub } = await p.subscribe(tid, { plan: "solo", status: "active" });
    await expectDrafts(tid, true);
    await p.setSub(sub, "paused");
    await expectDrafts(tid, false);
  });

  it("allows a tester's Solo grant to its last instant, then Free, and leaves the card trial unused", async () => {
    const tid = await signUp(), until = p.b.plus(TESTER_GRANT.days * DAY);
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: tid, plan: TESTER_GRANT.plan, until, note: "tester", by: "test", now: p.b.now() }));
    expect(await p.view(tid)).toMatchObject({ limits: PLAN_CATALOG.solo.limits, trialAvailable: true, grant: { plan: "solo" } });
    await p.setAgent(tid, "inquiry_followup", { enabled: true, budget: 5_000_000 });
    p.b.adv(TESTER_GRANT.days * DAY - 1); await expectDrafts(tid, true);
    p.b.adv(1); await expectDrafts(tid, false);
    expect(await p.view(tid)).toMatchObject({ limits: FREE_PLAN_LIMITS, readOnly: false, trialAvailable: true });
    await p.subscribe(tid, { plan: "solo", status: "trialing" });
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: tid, plan: "solo", until: p.b.plus(DAY), note: "tester", by: "test", now: p.b.now() }));
    p.b.adv(DAY); await expectDrafts(tid, true);
  });
});

describe("allowance edges and non-free tenants (PL-27)", () => {
  it("enforces paid email row, clamps kind budget, gates drafts, and waits on plan lock", async () => {
    const tid = await signUp();
    expect(await reserve(tid, 1, "inquiry_followup")).toMatchObject({ status: "cost_cap", capMicros: 0 });
    await expect(p.gate(tid, "agent.followup.draft", {})).rejects.toMatchObject(planLimit("modelAgents", 0));
    await p.subscribe(tid, { plan: "studio", status: "active" });
    expect(await reserve(tid, 1, "inquiry_followup")).toMatchObject({ status: "reserved" });
    const limit = PLAN_CATALOG.studio.limits.emailsPerMonth, actorId = await p.ownerMemberId(tid);
    await p.b.svc(`WITH a AS (INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
      SELECT $1::uuid,gen_random_uuid(),$2,'inbox.reply.send',
        jsonb_build_object('tenantId',$1::text,'type','test_message','id',gen_random_uuid()),
        '{}'::jsonb,'seed-'||gen_random_uuid(),'{}'::jsonb,$3 FROM generate_series(1,$4) RETURNING id)
      INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at)
      SELECT $1::uuid,gen_random_uuid(),id,$5,'{"channel":"email"}'::jsonb,$3 FROM a`,
    [tid, actorId, p.b.now(), limit - 1, MESSAGE_SEND_REQUESTED]);
    await expect(sendEmail(tid)).resolves.toBeDefined();
    await expect(sendEmail(tid)).rejects.toMatchObject(planLimit("emailsPerMonth", limit, limit));
    await p.setAgent(tid, "appointment_reminder", { budget: 2_000_000 });
    const cap = planModelCapMicros(PLAN_CATALOG.studio.limits);
    // The follow-up already holds 1 micro of the company budget, which is the same amount (agents.md G-22).
    expect([await reserve(tid, cap + 1), await reserve(tid, cap - 1), await reserve(tid, 1)])
      .toMatchObject([{ status: "cost_cap", capMicros: cap }, { status: "reserved", capMicros: cap },
        { status: "company_budget", spent: cap, capMicros: cap }]);

    const free = planModelCapMicros(FREE_PLAN_LIMITS);
    expect(await p.waitForPlanLock(tid, () => reserve(tid, free + 1), { whileLocked: lapseNow(tid) }))
      .toMatchObject({ status: "cost_cap", capMicros: free });
    const t2 = await signUp();
    await p.subscribe(t2, { plan: "studio", status: "active" });
    await expect(p.waitForPlanLock(t2, () => p.gate(t2, "agent.kind.settings.update", enableKind("inquiry_followup")),
      { whileLocked: lapseNow(t2) })).rejects.toMatchObject(planLimit("modelAgents", 0));
  });

  it("handles incomplete payment, native Shopify, freeTier opt-in, comped, grants, runtime denial, and scheduler", async () => {
    const tid = await signUp();
    await p.subscribe(tid, { plan: "pro", status: "incomplete" });
    expect(await p.view(tid)).toMatchObject({ status: "incomplete", limits: FREE_PLAN_LIMITS });
    await expect(invite(await p.planSession(tid))).rejects.toMatchObject(planLimit("seats", 1));
    await p.b.svc(`INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,
      status,connected_by,last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify',$3,$4,'Store','active',$5,$6,$6,$6)`,
    [tid, randomUUID(), `gid://shopify/Shop/${Date.now()}${Math.floor(Math.random() * 1e6)}`,
      `s${randomUUID().slice(0, 8)}.myshopify.com`, await p.ownerMemberId(tid), p.b.now()]);
    await expect(p.gate(tid, "connection.connect")).resolves.toBeUndefined();

    await p.setAgent(tid, "inquiry_followup", { enabled: true, budget: 1_000_000 });
    await p.beat("followup", 0, 3600);
    const v = await p.view(tid, { features: true, freeTier: true });
    const reason = (x: typeof v, plan: string) =>
      x.catalog.find((o) => o.plan === plan)!.features?.find((f) => f.kind === "inquiry_followup")?.offReason;
    expect(v.freeTier).toBe(true); expect(reason(v, "studio")).not.toBe("no_budget");
    expect((await p.view(await p.b.tenant(), { features: true, freeTier: true })).freeTier).toBe(false);
    await p.setAgent(tid, "inquiry_followup", { enabled: true, budget: 2_000_000 });
    const spend = (id: string, kind: string, micros: number) => p.b.svc(`INSERT INTO agent_model_calls (tenant_id,id,call_key,run_id,
      agent_kind,subject_id,lane,model,input_tokens,output_tokens,cost_micros,outcome,created_at)
      VALUES ($1,gen_random_uuid(),'test-spend',NULL,$3,NULL,'no_personal_data','fake-model',1,1,$4,'ok',$2)`, [id, p.b.now(), kind, micros]);
    await spend(tid, "inquiry_followup", 1_200_000);
    const spent = await p.view(tid, { features: true });
    expect([reason(spent, "studio"), reason(spent, "pro")]).toEqual(["no_budget", expect.not.stringMatching(/^no_budget$/)]);
    expect(await p.view(tid)).not.toHaveProperty("freeTier"); expect(spent).not.toHaveProperty("freeTier");
    const shared = await signUp();
    await p.subscribe(shared, { plan: "studio", status: "active" });
    await p.setAgent(shared, "inquiry_followup", { enabled: true, budget: 1_000_000 });
    await spend(shared, "review_request", 1_000_000);
    const full = await p.view(shared, { features: true });
    const own = (x: typeof v) => x.features?.find((f) => f.kind === "inquiry_followup")?.offReason;
    expect([own(full), reason(full, "studio"), reason(full, "pro")]).toEqual(["no_budget", "no_budget", null]);
    // On the bigger plan the same spend fits, and the smaller offer still says that it would not.
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: shared, plan: "pro", until: null, note: "test", by: "Operator", now: p.b.now() }));
    const bigger = await p.view(shared, { features: true });
    expect([own(bigger), reason(bigger, "studio"), reason(bigger, "pro")]).toEqual([null, "no_budget", null]);
    // The kind's own cap holds on every offer, however much the company has left.
    const capped = await signUp();
    await p.subscribe(capped, { plan: "studio", status: "active" });
    await p.setAgent(capped, "inquiry_followup", { enabled: true, budget: 100_000 });
    await spend(capped, "inquiry_followup", 100_000);
    const low = await p.view(capped, { features: true });
    expect([own(low), reason(low, "studio"), reason(low, "pro")]).toEqual(["no_budget", "no_budget", "no_budget"]);

    const comped = await p.b.tenant(), cs = await p.planSession(comped);
    expect(await cs.getBillingPlan()).toMatchObject({ status: "none", limits: null, readOnly: false });
    await expect(invite(cs)).resolves.toBeDefined(); await expect(invite(cs)).resolves.toBeDefined();
    await expect(p.gate(comped, "agent.kind.settings.update", enableKind("inquiry_followup"))).resolves.toBeUndefined();
    expect(await reserve(comped, 500_000)).toMatchObject({ status: "reserved", capMicros: 1_000_000 });
    for (let i = 0; i < 3; i += 1) await sendEmail(comped);
    const gt = await signUp();
    await p.b.h.service((tx) => setPlanGrant(tx, { tenantId: gt, plan: "pro", until: p.b.plus(DAY),
      note: "pilot", by: "Operator", now: p.b.now() }));
    const gs = await p.planSession(gt);
    expect(await gs.getBillingPlan()).toMatchObject({ limits: PLAN_CATALOG.pro.limits, grant: { plan: "pro" } });
    await expect(invite(gs)).resolves.toBeDefined();
    await expect(p.gate(gt, "agent.kind.settings.update", enableKind("inquiry_followup"))).resolves.toBeUndefined();
    p.b.adv(DAY); expect(await gs.getBillingPlan()).toMatchObject({ limits: FREE_PLAN_LIMITS });
    await expect(invite(gs)).rejects.toMatchObject(planLimit("seats", 1));
    await expect(p.b.h.database.db.tenant(comped, (tx) => markSelfSignup(tx, { tenantId: comped, now: p.b.now() })))
      .rejects.toBeDefined();
    const lapsed = await p.b.tenant(), { sub } = await p.subscribe(lapsed, { plan: "solo", status: "active" });
    for (const id of [gt, comped, lapsed]) for (const kind of ["inquiry_followup", "appointment_reminder"] as const)
      await p.setAgent(id, kind, { enabled: true, budget: 1_000_000 });
    const due = async () => (await p.b.h.service((tx) => dueFollowUpTenants(tx, p.b.now(), randomUUID()))).tenantIds;
    const dueReminders = async () => (await p.b.h.service((tx) => dueKindTenants(tx, "appointment_reminder", p.b.now(), randomUUID()))).tenantIds;
    expect(await due()).toEqual(expect.arrayContaining([comped, lapsed])); expect(await due()).not.toContain(gt);
    expect(await dueReminders()).toEqual(expect.arrayContaining([gt, comped, lapsed]));
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect(await p.view(lapsed)).toMatchObject({ readOnly: true });
    expect(await due()).not.toContain(lapsed);
    expect(await dueReminders()).toEqual(expect.arrayContaining([gt, comped])); expect(await dueReminders()).not.toContain(lapsed);
  });
});
