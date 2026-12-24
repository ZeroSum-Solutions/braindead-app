// Operator-granted plan (plans.md PL-21..PL-24): priority, clock expiry, read-only bypass, RLS, sync isolation.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { HubPlan } from "@zs/contracts";
import { clearPlanGrant, planLimits, readPlanGrant, setPlanGrant } from "../../src/index.js";
import { conflict, createPlanHarness, DAY, expectDenied, invite, planLimit, stripeId, type PlanHarness } from "./helpers.js";
import { unix } from "./plan-helpers.js";

let p: PlanHarness;
beforeAll(async () => { p = await createPlanHarness(); });
afterEach(async () => { await p.reset(); });
afterAll(async () => { await p?.close(); });

const grant = (tenantId: string, i: { plan?: HubPlan; until?: Date | null; note?: string; by?: string } = {}) =>
  p.b.h.service((tx) => setPlanGrant(tx, { tenantId, plan: i.plan ?? "pro",
    until: i.until === undefined ? null : i.until, note: i.note ?? "agency retainer", by: i.by ?? "Operator", now: p.b.now() }));
const stored = (tid: string) => p.b.h.service((tx) => readPlanGrant(tx, tid));
const clear = (tid: string) => p.b.h.service((tx) => clearPlanGrant(tx, { tenantId: tid, now: p.b.now() }));
const tokLim = (used?: number) => planLimit("automationTokens", 0, used);
const gcols = (r: Record<string, any> | undefined) =>
  ({ plan: r?.granted_plan, until: r?.granted_until, note: r?.grant_note, at: r?.granted_at, by: r?.granted_by });

describe("grant priority and expiry (PL-21)", () => {
  it("wins over trialing solo, expires at the exact clock instant, and restores on clear", async () => {
    const tid = await p.b.tenant();
    await p.subscribe(tid, { plan: "solo", status: "trialing" });
    expect(await p.planRow(tid)).toMatchObject({ plan: "solo", status: "trialing" });
    await expect(p.createToken(tid)).rejects.toMatchObject(tokLim());
    const ch = await grant(tid, { plan: "pro" });
    expect([ch.before, ch.after]).toEqual([null, expect.objectContaining(
      { plan: "pro", until: null, note: "agency retainer", grantedBy: "Operator" })]);
    await expect(p.createToken(tid)).resolves.toBeDefined();
    expect(await p.view(tid)).toMatchObject({ limits: { automationTokens: 10, seats: 15 }, status: "trialing", plan: "solo" });
    expect((await clear(tid)).after).toBeNull();
    await expect(p.createToken(tid)).rejects.toMatchObject(tokLim(1));
    await grant(tid, { until: p.b.plus(2 * DAY) });
    await expect(p.createToken(tid)).resolves.toBeDefined();
    p.b.adv(2 * DAY - 1); await expect(p.createToken(tid)).resolves.toBeDefined();
    p.b.adv(1); await expect(p.createToken(tid)).rejects.toMatchObject(tokLim());
    const v = await p.view(tid);
    expect([v.grant, v.limits, (await stored(tid))?.plan]).toEqual([undefined, expect.objectContaining({ automationTokens: 0 }), "pro"]);
  });

  it("applies limits without a subscription, reverts to comped on expiry, and ignores add-ons", async () => {
    const tid = await p.b.tenant();
    expect(await p.planRow(tid)).toBeUndefined();
    await grant(tid, { plan: "solo", until: p.b.plus(DAY) });
    expect(await p.planRow(tid)).toMatchObject({ status: "none", plan: null, granted_plan: "solo", billing_provider: "stripe" });
    const s = await p.planSession(tid);
    await expect(p.createToken(tid)).rejects.toMatchObject(tokLim());
    await expect(invite(s)).resolves.toBeDefined();
    await expect(invite(s)).rejects.toMatchObject(planLimit("seats", 2, 2));
    p.b.adv(DAY); await expect(invite(s)).resolves.toBeDefined();
    expect(await s.getBillingPlan()).toMatchObject({ status: "none", limits: null, readOnly: false });
    const now = new Date(), base = { plan: "studio" as const, status: "active" as const, extra_connections: 5,
      granted_plan: "pro" as const, granted_until: null, tester_code_id: null, read_only_after: null, free_tier: false };
    expect([planLimits(base, now), planLimits({ ...base, granted_plan: null }, now), planLimits({ ...base, granted_until: now }, now)])
      .toMatchObject([{ managedConnections: 10, automationTokens: 10 }, { managedConnections: 8, automationTokens: 2 },
        { managedConnections: 8 }]);
  });
});

describe("read-only bypass and visibility (PL-21, PL-22)", () => {
  it("lifts past-due and canceled read-only while active and hides note/operator", async () => {
    const tid = await p.b.tenant(), { sub } = await p.subscribe(tid, { plan: "studio", status: "active" });
    p.fake.subscriptions.set(sub.id, { ...sub, status: "past_due" });
    await p.failInv(sub, stripeId("in")); p.b.adv(8 * DAY);
    const s = await p.planSession(tid);
    expect(await s.getBillingPlan()).toMatchObject({ status: "past_due", readOnly: true });
    await expect(p.gate(tid, "booking.create")).rejects.toMatchObject(conflict("plan_read_only"));
    const until = p.b.plus(10 * DAY);
    await grant(tid, { plan: "solo", until, note: "secret retainer terms", by: "Dana Operator" });
    const v = await s.getBillingPlan();
    expect(v).toMatchObject({ status: "past_due", readOnly: false, limits: { seats: 2 },
      grant: { source: "grant", plan: "solo", grantedUntil: until.toISOString() } });
    expect(JSON.stringify(v)).not.toMatch(/secret retainer|Dana Operator/);
    await expect(s.upsertContact({ displayName: "Ada Halden", email: "ada@haldenrowe.example" }, `c-${randomUUID()}`))
      .resolves.toBeDefined();
    await expect(p.gate(tid, "booking.create")).resolves.toBeUndefined();
    p.b.adv(10 * DAY); await expect(p.gate(tid, "booking.create")).rejects.toMatchObject(conflict("plan_read_only"));
    await grant(tid, { plan: "pro" }); await expect(p.gate(tid, "booking.create")).resolves.toBeUndefined();
    await clear(tid); expect("grant" in await s.getBillingPlan()).toBe(false);
    await expect(p.gate(tid, "booking.create")).rejects.toMatchObject(conflict("plan_read_only"));
    const c = await p.b.tenant();
    await p.b.svc("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) "
      + "VALUES ($1,'studio','month','canceled',$2,$2,$2)", [c, p.b.now()]);
    await expect(p.gate(c, "booking.create")).rejects.toMatchObject(conflict("plan_read_only"));
    await grant(c, { plan: "studio" }); await expect(p.gate(c, "booking.create")).resolves.toBeUndefined();
    expect(await p.view(c)).toMatchObject({ status: "canceled", readOnly: false, readOnlyAfter: expect.any(String) });
  });
});

describe("tenancy, constraints, operator functions, and sync isolation (PL-23, PL-24)", () => {
  it("blocks runtime writes, cross-tenant access, and column privileges", async () => {
    const { a, b: o } = p.b.h.fixture;
    await grant(a.tenantId, { plan: "pro", note: "tenant a only" });
    expect((await p.b.asTenant(a.tenantId, "SELECT granted_plan, grant_note FROM tenant_plans")).rows)
      .toEqual([{ granted_plan: "pro", grant_note: "tenant a only" }]);
    const denied: Array<[string, unknown[]]> = [
      ["UPDATE tenant_plans SET granted_plan='pro', grant_note='x', granted_at=now(), granted_by='me'", []],
      ["UPDATE tenant_plans SET granted_until=NULL", []], ["UPDATE tenant_plans SET free_tier=true", []],
      ["INSERT INTO tenant_plans (tenant_id,free_tier,created_at,updated_at) VALUES ($1,true,now(),now())", [o.tenantId]],
      ["UPDATE tenant_plans SET granted_plan=NULL, grant_note=NULL, granted_at=NULL, granted_by=NULL, granted_until=NULL", []],
      ["INSERT INTO tenant_plans (tenant_id,granted_plan,grant_note,granted_at,granted_by,created_at,updated_at) "
        + "VALUES ($1,'pro','x',now(),'me',now(),now())", [o.tenantId]],
    ];
    for (const tid of [a.tenantId, o.tenantId]) await expectDenied((sql, args) => p.b.asTenant(tid, sql, args), denied);
    expect((await p.b.asTenant(o.tenantId, "SELECT granted_plan FROM tenant_plans")).rows).toEqual([]);
    expect((await p.b.asTenant(o.tenantId, "SELECT granted_plan FROM tenant_plans WHERE tenant_id=$1", [a.tenantId])).rows).toEqual([]);
    expect("grant" in await p.view(o.tenantId)).toBe(false);
    for (const col of ["granted_plan", "granted_until", "grant_note", "granted_at", "granted_by", "free_tier"])
      for (const role of ["authenticated", "zs_runtime"]) for (const op of ["UPDATE", "INSERT"])
        expect((await p.b.row<{ ok: boolean }>("SELECT has_column_privilege($1,'public.tenant_plans',$2,$3) AS ok",
          [role, col, op])).ok, `${role} ${op} ${col}`).toBe(false);
    expect(await p.planRow(a.tenantId)).toMatchObject({ granted_plan: "pro", grant_note: "tenant a only" });
  });

  it("enforces check constraints and validates operator set/clear", async () => {
    const tid = await p.b.tenant();
    await p.b.svc("INSERT INTO tenant_plans (tenant_id,created_at,updated_at) VALUES ($1,now(),now())", [tid]);
    const all = (plan: string, note: string) => `granted_plan='${plan}', grant_note='${note}', granted_at=now(), granted_by='me'`;
    const upd = (set: string) => p.b.svc(`UPDATE tenant_plans SET ${set} WHERE tenant_id=$1`, [tid]);
    for (const [set, match] of [
      ["granted_plan='pro'", { code: "23514", constraint: "tenant_plans_grant_all_or_none" }],
      ["grant_note='x', granted_at=now(), granted_by='me'", { constraint: "tenant_plans_grant_all_or_none" }],
      ["granted_until=now()", { constraint: "tenant_plans_grant_all_or_none" }],
      [all("pro", ""), { code: "23514", constraint: "tenant_plans_grant_note" }],
      [all("pro", " padded "), { constraint: "tenant_plans_grant_note" }],
      [all("enterprise", "x"), { code: "22P02" }],
    ] as const) await expect(upd(set), set).rejects.toMatchObject(match);
    await expect(upd(all("pro", "ok"))).resolves.toBeDefined();
    const op = await p.b.tenant(), now = p.b.now(), first = await grant(op, { plan: "solo", note: "first" });
    const sec = await grant(op, { plan: "pro", note: "  second  ", by: " Dana ", until: p.b.plus(DAY) });
    expect([sec.before, sec.after]).toMatchObject([
      { plan: "solo", note: "first" }, { plan: "pro", note: "second", grantedBy: "Dana", grantedAt: first.after!.grantedAt }]);
    for (const bad of [{ until: now }, { until: p.b.plus(-1) }, { note: "   " }, { note: "n".repeat(201) },
      { by: "" }, { plan: "enterprise" as HubPlan }]) await expect(grant(op, bad)).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(grant(randomUUID())).rejects.toMatchObject({ code: "NotFound" });
    expect([(await stored(op))?.plan, (await clear(op)).before?.plan, await clear(op)])
      .toEqual(["pro", "pro", { before: null, after: null }]);
    await expect(p.b.h.service((tx) => clearPlanGrant(tx, { tenantId: randomUUID(), now }))).rejects.toMatchObject({ code: "NotFound" });
  });

  it("keeps grant columns through billing syncs and forbids grant references in sync modules", async () => {
    const tid = await p.b.tenant(), { sub } = await p.subscribe(tid, { plan: "solo", status: "trialing" });
    await grant(tid, { plan: "pro", until: p.b.plus(30 * DAY), note: "keep me", by: "Dana" });
    const before = gcols(await p.planRow(tid));
    const subsBefore = await p.b.h.rows("SELECT id, plan, status FROM plan_subscriptions WHERE tenant_id=$1", [tid]);
    await p.setSub(sub, "active");
    const row = await p.planRow(tid);
    expect([row, gcols(row)]).toEqual([expect.objectContaining({ status: "active", plan: "solo" }), before]);
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    const after = await p.planRow(tid);
    expect([after?.status, after?.read_only_after !== null, gcols(after)]).toEqual(["canceled", true, before]);
    expect(await p.b.h.rows("SELECT id, plan, status FROM plan_subscriptions WHERE tenant_id=$1", [tid])).not.toEqual(subsBefore);
    expect(await p.view(tid)).toMatchObject({ status: "canceled", readOnly: false, grant: { plan: "pro" } });
    await p.b.svc("UPDATE tenant_plans SET founding_invite=true WHERE tenant_id=$1", [tid]);
    expect(gcols(await p.planRow(tid))).toEqual(before);
    const dir = new URL("../../src/billing/", import.meta.url);
    for (const f of ["plan-events.ts", "plan-shopify.ts", "shopify-plans.ts", "processor.ts", "plan-stripe.ts", "topups.ts", "stripe.ts"])
      expect(readFileSync(new URL(f, dir), "utf8"), f).not.toMatch(/granted_|grant_note/);
  });
});
