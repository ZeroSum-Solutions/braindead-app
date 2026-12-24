// Hub plans (plans.md PL-2..PL-26) on local Postgres with loopback fake Stripe. Synthetic data.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Transaction, TransactionOptions } from "@zs/db";
import { CONNECTION_CONNECT_ACTION, PLAN_CATALOG, PLAN_CHECKOUT_CREATE_ACTION } from "@zs/contracts";
import { cannotBeApproved } from "../../src/approvals/index.js";
import { lockMembership } from "../../src/members/access.js";
import { derivedId, mapError, memberDispatch } from "../../src/edge/index.js";
import {
  connectIdempotencyKey, createSession, createTemplateSession, PLAN_CHECKOUT_LIFETIME_MS, planGate,
  READ_ONLY_ALLOWED_ACTIONS, setFoundingInvite, SHOPIFY_LINK_CHECKOUT_GATE_MS,
} from "../../src/index.js";
import { conflict, createPlanHarness, DAY, expectDenied, invite, planLimit, stripeId, type PlanHarness } from "./helpers.js";
import { PLAN_RETURN_URL, plansClient, subscription, unix } from "./plan-helpers.js";

let p: PlanHarness;
beforeAll(async () => { p = await createPlanHarness(); });
afterEach(async () => { await p.reset(); });
afterAll(async () => { await p?.close(); });

const lastForm = () => p.fake.received.filter((r) => r.path === "/v1/checkout/sessions").at(-1)!;
const sessCalls = () => p.fake.received.filter((r) => r.path === "/v1/checkout/sessions").length;
const invRow = (tid: string, id: string) =>
  p.b.row("SELECT status, first_failed_at, resolved_at, updated_at FROM plan_invoices WHERE tenant_id=$1 AND id=$2", [tid, id]);
const invCount = async (tid: string) =>
  Number((await p.b.row<{ n: number }>("SELECT count(*)::int AS n FROM plan_invoices WHERE tenant_id=$1", [tid])).n);
const roAfter = async (tid: string) => (await p.planRow(tid))!.read_only_after?.getTime() ?? null;
const chk = (tid: string, plan: "solo" | "studio" | "pro", interval: "month" | "year" = "month", key = `plan-${randomUUID()}`, extra = 0) =>
  p.planSession(tid).then((s) => s.startPlanCheckout({ plan, interval, ...(extra ? { extraConnections: extra } : {}) }, key));
const delRun = async (ev: Record<string, unknown>, reader = true) => { await p.b.deliver(ev); return p.worker(reader).runOnce(); };
const seedVoice = (tid: string, on: boolean) => p.b.h.service(async (tx) => {
  const at = p.b.now(), ph = `+1555${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
  await tx.query("INSERT INTO sms_numbers (tenant_id,phone_number,created_at,updated_at) VALUES ($1,$2,$3,$3)", [tid, ph, at]);
  await tx.query("INSERT INTO voice_textback_disclosures (tenant_id,version,text,created_at) VALUES ($1,'v1','Link text.',$2)", [tid, at]);
  await tx.query("INSERT INTO voice_numbers (tenant_id,phone_number,forward_to_e164,textback_enabled,booking_url,"
    + "disclosure_version,created_at,updated_at) VALUES ($1,$2,'+15550000001',$3,'https://example.com/book','v1',$4,$4)",
  [tid, ph, on, at]);
});

describe("starting a plan checkout (PL-4, PL-5)", () => {
  it("stores terms, posts exact form, replays, and enforces guards and 25-min retry window", async () => {
    const tid = await p.b.tenant(), at = p.b.now(), res = await chk(tid, "pro", "month", "plan-key-1", 2);
    expect(res.checkout).toMatchObject({ plan: "pro", interval: "month", extraConnections: 2,
      founding: false, trialDays: 14, status: "pending" });
    expect(res.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    const sent = lastForm();
    expect([sent.headers["idempotency-key"], sent.form.customer]).toEqual([`zsp-${res.checkout.id}`, undefined]);
    expect(sent.form).toMatchObject({ mode: "subscription", "line_items[0][price]": "price_hub_pro_month",
      "line_items[0][quantity]": "1", "line_items[1][price]": "price_hub_connection_month", "line_items[1][quantity]": "2",
      "metadata[zs_tenant]": tid, "metadata[zs_checkout]": res.checkout.id, "subscription_data[metadata][zs_tenant]": tid,
      "subscription_data[trial_period_days]": "14", payment_method_collection: "always",
      success_url: `${PLAN_RETURN_URL}?checkout=success`, cancel_url: `${PLAN_RETURN_URL}?checkout=cancelled`,
      expires_at: String(Math.floor((at.getTime() + PLAN_CHECKOUT_LIFETIME_MS) / 1000)) });
    const calls = p.fake.received.length;
    expect([await chk(tid, "pro", "month", "plan-key-1", 2), p.fake.received.length]).toEqual([res, calls]);
    await expect(chk(tid, "pro", "year")).rejects.toMatchObject(conflict("checkout_open", { checkoutUrl: res.checkoutUrl }));
    p.b.adv(PLAN_CHECKOUT_LIFETIME_MS + 1);
    await expect(chk(tid, "pro", "year", undefined, 1)).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(chk(tid, "pro", "year")).resolves.toBeDefined();
    await p.b.session(tid, { role: "staff" });
    const staffId = (await p.b.row<{ user_id: string }>(
      "SELECT user_id FROM tenant_members WHERE tenant_id=$1 AND role='staff' LIMIT 1", [tid])).user_id;
    await expect((await p.planSession(tid, { actorId: staffId })).startPlanCheckout({ plan: "solo", interval: "month" },
      `plan-${randomUUID()}`)).rejects.toMatchObject({ code: "TenantDenied" });
    await expect((await p.planSession(tid, { plans: false })).startPlanCheckout({ plan: "solo", interval: "month" },
      `plan-${randomUUID()}`)).rejects.toMatchObject({ code: "NotFound" });

    const ex = await p.b.tenant(), { sub, customer } = await p.subscribe(ex);
    await expect(chk(ex, "pro")).rejects.toMatchObject(conflict("plan_exists"));
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect([(await chk(ex, "pro")).checkout.trialDays, lastForm().form.customer,
      lastForm().form["subscription_data[trial_period_days]"]]).toEqual([0, customer, undefined]);

    const rT = await p.b.tenant(); p.fake.fail(503);
    await expect(chk(rT, "solo", "month", "plan-retry")).rejects.toMatchObject({ name: "StripeRequestFailed" });
    p.b.adv(25 * 60_000); const c1 = sessCalls(), ok = await chk(rT, "solo", "month", "plan-retry");
    expect([sessCalls(), (await p.checkoutRow(rT, ok.checkout.id)).checkout_url]).toEqual([c1 + 1, ok.checkoutUrl]);
    const late = await p.b.tenant(); p.fake.fail(503);
    await expect(chk(late, "solo", "month", "plan-late")).rejects.toBeDefined();
    p.b.adv(25 * 60_000 + 1); const c2 = sessCalls();
    await expect(chk(late, "solo", "month", "plan-late")).rejects.toMatchObject(conflict("checkout_closed"));
    expect(sessCalls()).toBe(c2);
    const rep = await p.b.tenant(), first = await chk(rep, "solo", "month", "plan-replay");
    p.b.adv(25 * 60_000); const c3 = sessCalls();
    expect(await chk(rep, "solo", "month", "plan-replay")).toEqual(first);
    p.b.adv(1); await expect(chk(rep, "solo", "month", "plan-replay")).rejects.toMatchObject(conflict("checkout_closed"));
    expect(sessCalls()).toBe(c3);
  });

  it.each([[409, 503], [429, 503], [500, 503], [503, 503], [400, 500], [402, 500]])(
    "maps Stripe %i on Checkout Session to HTTP %i", async (s, http) => {
      p.fake.fail(s);
      const e = await chk(await p.b.tenant(), "solo").then(() => null, (x: unknown) => x);
      expect([e, mapError(e).status]).toMatchObject([{ name: "StripeRequestFailed" }, http]);
    });
});

describe("applying plan events and holds (PL-2, PL-10)", () => {
  it("handles out-of-order events, waits/not_ours/expired, grace to read-only, recovery, and replacement", async () => {
    const tid = await p.b.tenant(), started = await chk(tid, "studio", "month", undefined, 1), cust = stripeId("cus");
    const sub = subscription({ id: stripeId("sub"), customer: cust, tenantId: tid, checkoutId: started.checkout.id,
      status: "trialing", at: p.b.now(), plan: "studio", extraConnections: 1, trialEnd: p.b.plus(14 * DAY) });
    p.fake.subscriptions.set(sub.id, sub);
    await p.b.deliver(p.subEvent("customer.subscription.updated", sub));
    await p.b.deliver(p.b.event("checkout.session.completed", { id: stripeId("cs"), object: "checkout.session",
      mode: "subscription", customer: cust, subscription: sub.id, metadata: { zs_tenant: tid, zs_checkout: started.checkout.id } }));
    expect((await delRun(p.subEvent("customer.subscription.created", { ...sub, status: "incomplete" }))).outcomes)
      .toEqual({ plan_synced: 3 });
    expect([await p.planRow(tid), (await p.checkoutRow(tid, started.checkout.id)).status, await p.view(tid)]).toMatchObject([
      { plan: "studio", plan_interval: "month", status: "trialing", extra_connections: 1, stripe_customer_id: cust,
        stripe_subscription_id: sub.id, trial_used: true, read_only_after: null }, "completed",
      { status: "trialing", plan: "studio", readOnly: false, trialAvailable: false, portalEnabled: true,
        limits: { managedConnections: 4, seats: 6 } }]);
    const str = subscription({ id: stripeId("sub"), customer: stripeId("cus"), tenantId: randomUUID(),
      status: "active", at: p.b.now() });
    expect((await delRun(p.subEvent("customer.subscription.updated", { ...str, metadata: {} }))).outcomes).toEqual({ wait: 1 });
    await p.b.settle();
    expect((await delRun(p.subEvent("customer.subscription.updated", sub), false)).outcomes).toEqual({ wait: 1 });
    await p.b.settle(); p.fake.subscriptions.delete(sub.id); const dropInv = stripeId("in");
    expect((await delRun(p.invoiceEvent("invoice.payment_failed", sub, dropInv))).outcomes).toEqual({ not_ours: 1 });
    expect(await p.b.h.rows("SELECT 1 FROM plan_invoices WHERE tenant_id=$1 AND id=$2", [tid, dropInv])).toEqual([]);

    const expT = await p.b.tenant(), exp = await chk(expT, "pro");
    const expEv = () => p.b.event("checkout.session.expired", { id: stripeId("cs"), object: "checkout.session",
      mode: "subscription", status: "expired", customer: null, subscription: null,
      metadata: { zs_tenant: expT, zs_checkout: exp.checkout.id } });
    expect([(await delRun(expEv())).outcomes, (await p.checkoutRow(expT, exp.checkout.id)).status, (await delRun(expEv())).outcomes])
      .toEqual([{ expired: 1 }, "expired", { ignored: 1 }]);

    const gT = await p.b.tenant(), { sub: gSub, customer: gCust } = await p.subscribe(gT);
    await p.failInv(gSub);
    expect([await p.planRow(gT), cannotBeApproved(PLAN_CHECKOUT_CREATE_ACTION)])
      .toMatchObject([{ status: "active", read_only_after: null, payment_failed_at: null }, true]);
    const fAt = p.b.now(); p.fake.subscriptions.set(gSub.id, { ...gSub, status: "past_due" });
    const inv = await p.failInv(gSub), s = await p.planSession(gT);
    expect([await roAfter(gT), (await s.getBillingPlan()).readOnly]).toEqual([unix(fAt) * 1000 + 7 * DAY, false]);
    p.b.adv(8 * DAY); expect(await s.getBillingPlan()).toMatchObject({ readOnly: true, status: "past_due" });
    const ref = await s.upsertContact({ displayName: "Ada Halden", email: "ada@haldenrowe.example" }, `c-${randomUUID()}`)
      .then(() => null, (e: unknown) => e);
    expect([ref, mapError(ref)]).toMatchObject([conflict("plan_read_only"),
      { status: 409, body: { error: { details: { reason: "plan_read_only" } } } }]);
    await expect(s.createTopUp({ amount: 1_000 }, `t-${randomUUID()}`)).resolves.toBeDefined();
    p.fake.subscriptions.set(gSub.id, { ...gSub, status: "active" });
    await p.b.deliver(p.invoiceEvent("invoice.paid", gSub, inv));
    await delRun(p.invoiceEvent("invoice.payment_failed", gSub, inv));
    expect(await p.planRow(gT)).toMatchObject({ status: "active", read_only_after: null, payment_failed_at: null });
    await expect(s.upsertContact({ displayName: "Ada Halden", email: "ada@haldenrowe.example" }, `c-${randomUUID()}`))
      .resolves.toBeDefined();

    const endAt = p.b.now();
    await p.setSub(gSub, "canceled", "customer.subscription.deleted", { ended_at: unix(endAt) });
    expect(await roAfter(gT)).toBe(unix(endAt) * 1000); p.b.adv(1_000);
    const next = await chk(gT, "pro"), repl = subscription({ id: stripeId("sub"), customer: gCust, tenantId: gT,
      checkoutId: next.checkout.id, status: "incomplete", at: p.b.now(), plan: "pro" });
    await p.setSub(repl, "incomplete", "customer.subscription.created"); expect((await s.getBillingPlan()).readOnly).toBe(true);
    await p.setSub(repl, "active"); expect(await s.getBillingPlan()).toMatchObject({ readOnly: false, plan: "pro", status: "active" });
  });

  it("ignores delayed/undated/skewed failures, protects paid invoices, and tracks forgiven grace", async () => {
    const t1 = await p.b.tenant(), { sub: s1 } = await p.subscribe(t1), first = stripeId("in"), d0 = p.b.now();
    p.fake.subscriptions.set(s1.id, { ...s1, status: "past_due" }); await p.failInv(s1, first);
    p.b.adv(DAY); const d1 = p.b.now(); await p.setSub(s1, "active");
    p.b.adv(10 * DAY); const d2 = p.b.now(); p.fake.subscriptions.set(s1.id, { ...s1, status: "past_due" }); await p.failInv(s1);
    for (const st of [d0, d1, null]) {
      await p.failInv(s1, first, st);
      expect([await invRow(t1, first), await roAfter(t1)]).toMatchObject([
        { status: "resolved", first_failed_at: new Date(unix(d0) * 1000), resolved_at: new Date(unix(d1) * 1000) },
        unix(d2) * 1000 + 7 * DAY]);
    }
    p.b.adv(DAY); const d3 = p.b.now(); await p.failInv(s1, first); await p.failInv(s1, first, d0);
    expect([await invRow(t1, first), await roAfter(t1)])
      .toMatchObject([{ status: "failed", first_failed_at: new Date(unix(d3) * 1000) }, unix(d2) * 1000 + 7 * DAY]);

    const t2 = await p.b.tenant(), { sub: s2 } = await p.subscribe(t2), r0 = p.b.now();
    p.fake.subscriptions.set(s2.id, { ...s2, status: "past_due" }); await p.failInv(s2);
    p.b.adv(3 * DAY); const r3 = p.b.now(); p.fake.subscriptions.set(s2.id, { ...s2, status: "active" });
    const sec = await p.failInv(s2, stripeId("in"), r0);
    expect(await invRow(t2, sec)).toMatchObject({ status: "resolved", first_failed_at: new Date(unix(r0) * 1000),
      resolved_at: new Date(unix(r3) * 1000) });
    await p.failInv(s2, sec, new Date(r0.getTime() + DAY));
    expect(await invRow(t2, sec)).toMatchObject({ status: "resolved" });

    const t3 = await p.b.tenant(), { sub: s3 } = await p.subscribe(t3);
    p.fake.subscriptions.set(s3.id, { ...s3, status: "past_due" }); const f3 = await p.failInv(s3);
    p.fake.skewMs = 60_000; p.b.adv(DAY); const start3 = p.b.now(), rec = new Date(unix(start3) * 1000 + 60_000);
    await p.setSub(s3, "active"); await p.failInv(s3, f3, new Date(start3.getTime() + 30_000));
    expect(await invRow(t3, f3)).toMatchObject({ status: "resolved", resolved_at: rec });
    await p.failInv(s3, f3, new Date(rec.getTime() + 1_000));
    expect(await invRow(t3, f3)).toMatchObject({ status: "failed", first_failed_at: new Date(rec.getTime() + 1_000) });
    p.fake.skewMs = 0;

    const t4 = await p.b.tenant(), { sub: s4 } = await p.subscribe(t4), a4 = stripeId("in");
    await p.setSub(s4, "past_due"); await p.failInv(s4, a4); p.b.adv(DAY); await p.setSub(s4, "active");
    p.b.adv(DAY); const delAt = p.b.now(); p.b.adv(DAY); await p.setSub(s4, "past_due");
    p.b.adv(DAY); await p.setSub(s4, "active"); p.b.adv(DAY); const g5 = p.b.now();
    await p.setSub(s4, "past_due"); await p.failInv(s4);
    for (const [id, ts] of [[a4, delAt], [stripeId("in"), delAt], [stripeId("in"), null]] as const) await p.failInv(s4, id, ts);
    expect([await invCount(t4), await roAfter(t4)]).toEqual([2, unix(g5) * 1000 + 7 * DAY]);
    const paid = stripeId("in"); await delRun(p.invoiceEvent("invoice.paid", s4, paid));
    const pb = await invRow(t4, paid); p.b.adv(DAY); await p.failInv(s4, paid, p.b.now());
    expect(await invRow(t4, paid)).toEqual(pb);
    await p.setSub(s4, "active"); p.b.adv(30 * DAY); const forg = p.b.now();
    p.fake.subscriptions.set(s4.id, { ...s4, status: "past_due" }); await p.failInv(s4);
    expect([await roAfter(t4), (await p.view(t4)).readOnly]).toEqual([unix(forg) * 1000 + 7 * DAY, false]);
  });

  it("handles unknown lookup keys (existing & held alerts), advisory lock race, and duplicate paying sub", async () => {
    const dt = await p.b.tenant(), { sub: ds, customer: dc } = await p.subscribe(dt, { plan: "solo" });
    p.fake.subscriptions.set(ds.id, { ...ds, items: { ...ds.items,
      data: ds.items.data.map((i) => ({ ...i, price: { id: "price_moved", lookup_key: "renamed" } })) } });
    await delRun(p.subEvent("customer.subscription.updated", ds));
    expect(await p.planRow(dt)).toMatchObject({ plan: "solo", status: "active" });
    p.b.adv(1_000);
    const dup = subscription({ id: stripeId("sub"), customer: dc, tenantId: dt, status: "active", at: p.b.now(), plan: "pro" });
    p.fake.subscriptions.set(dup.id, dup);
    expect((await delRun(p.subEvent("customer.subscription.created", dup))).outcomes).toEqual({ plan_duplicate: 1 });
    expect(await p.planRow(dt)).toMatchObject({ plan: "pro", stripe_subscription_id: dup.id });

    const ALERT = "SELECT * FROM cron_alerts WHERE job='billing-plan-price'";
    const alertRow = () => p.b.row<Record<string, any>>(ALERT);
    const clearAlerts = async () => {
      await p.b.h.database.pool.query("DELETE FROM cron_alerts WHERE job='billing-plan-price'");
      await p.b.h.database.pool.query("UPDATE plan_subscriptions SET status='canceled' WHERE provider='stripe' AND plan IS NULL");
    };
    const addHold = async (clear = false) => {
      if (clear) await clearAlerts();
      const tid = await p.b.tenant(), st = await chk(tid, "studio");
      const sub = subscription({ id: stripeId("sub"), customer: stripeId("cus"), tenantId: tid,
        checkoutId: st.checkout.id, status: "active", at: p.b.now(), lookupKey: "hub_unknown_month" });
      p.fake.subscriptions.set(sub.id, sub);
      await p.b.deliver(p.subEvent("customer.subscription.created", sub));
      return { tid, sub };
    };
    const fix = async (h: { tid: string; sub: ReturnType<typeof subscription> }, plan: "solo" | "pro") => {
      const f = subscription({ id: h.sub.id, customer: h.sub.customer, tenantId: h.tid, status: "active", at: p.b.now(), plan });
      p.fake.subscriptions.set(h.sub.id, f); await p.b.deliver(p.subEvent("customer.subscription.updated", f));
    };

    const h = await addHold(true), t0 = p.b.now();
    expect((await p.worker().runOnce()).outcomes).toEqual({ plan_held: 1 });
    expect([await p.planRow(h.tid), await p.view(h.tid)]).toMatchObject([
      { plan: "solo", plan_interval: "month", status: "active", read_only_after: null },
      { status: "active", plan: "solo", limits: PLAN_CATALOG.solo.limits }]);
    await expect(p.gate(h.tid, "agent.run.start", {})).resolves.toBeUndefined();
    expect(await p.b.row("SELECT plan, status FROM plan_subscriptions WHERE tenant_id=$1 AND id=$2", [h.tid, h.sub.id]))
      .toEqual({ plan: null, status: "active" });
    await expect(chk(h.tid, "pro", "year")).rejects.toMatchObject(conflict("plan_price_hold"));
    const a0 = await alertRow();
    expect([a0, a0.last_error.includes(h.sub.id), a0.last_error.includes(h.tid)])
      .toMatchObject([{ failure_count: 1, resolved_at: null, notified_at: null, opened_at: t0 }, true, true]);
    p.b.adv(1_000); await delRun(p.subEvent("customer.subscription.updated", h.sub));
    expect(await alertRow()).toMatchObject({ failure_count: 2, resolved_at: null, opened_at: t0 });
    p.b.adv(1_000); await fix(h, "pro");
    expect([(await p.worker().runOnce()).outcomes, (await alertRow()).resolved_at]).toEqual([{ plan_synced: 1 }, p.b.now()]);
    await expect(chk(h.tid, "pro", "year")).rejects.toMatchObject(conflict("plan_exists"));

    const c = await addHold(true); await p.worker().runOnce(); p.b.adv(1_000);
    expect((await p.setSub(c.sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) })).outcomes)
      .toEqual({ mismatch: 1 });
    expect([(await alertRow()).resolved_at, (await p.view(c.tid)).readOnly]).toEqual([p.b.now(), true]);
    p.b.adv(PLAN_CHECKOUT_LIFETIME_MS); expect(await chk(c.tid, "pro")).toHaveProperty("checkoutUrl");

    const r1 = await addHold(true), r2 = await addHold(false); await p.worker().runOnce(); p.b.adv(1_000);
    await fix(r1, "pro"); await fix(r2, "solo"); await Promise.all([p.worker().runOnce(), p.worker().runOnce()]);
    expect((await alertRow()).resolved_at).not.toBeNull();

    const lh = await addHold(true), other = await p.b.tenant();
    await p.worker().runOnce(); p.b.adv(1_000); await fix(lh, "pro");
    let locked!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => { locked = r; }), mayCommit = new Promise<void>((r) => { release = r; });
    const holder = p.b.h.service(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('billing-plan-price', 0))"); locked(); await mayCommit;
      await tx.query("INSERT INTO plan_subscriptions (tenant_id,id,status,plan,plan_interval,started_at,status_since,"
        + "created_at,updated_at) VALUES ($1,$2,'active',NULL,NULL,$3,$3,$3,$3)", [other, stripeId("sub"), p.b.now()]);
    });
    await ready; const rec = p.worker().runOnce();
    const waitQ = () => p.b.h.database.pool.query(
      "SELECT 1 FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) "
        + "AND locktype='advisory' AND NOT granted");
    try {
      for (let i = 0; i < 100; i += 1) { if ((await waitQ()).rowCount) break; await new Promise((r) => setTimeout(r, 20)); }
      expect((await waitQ()).rowCount).toBe(1);
    } finally { release(); await holder; }
    expect([(await rec).outcomes, (await alertRow()).resolved_at]).toEqual([{ plan_synced: 1 }, null]);
    await clearAlerts(); await p.subscribe(await p.b.tenant(), { plan: "studio" });
    expect(await p.b.h.rows(ALERT)).toEqual([]);
  });
});

describe("limits (PL-8), founding (PL-11), providers (PL-14/17), Portal (PL-6), and tenancy (PL-12)", () => {
  const SHOP = "testshop.myshopify.com";
  const connect = async (tid: string) => {
    const cid = randomUUID(), oid = await p.ownerMemberId(tid), key = connectIdempotencyKey(cid);
    await p.b.svc(`INSERT INTO connection_attempts (tenant_id,id,connection_id,toolkit,composio_account_id,auth_config_id,account_domain,
      created_by,browser_hash,status,external_account_id,expires_at,created_at,updated_at)
      VALUES ($1,$2,$3,'shopify',$4,'ac_shopify',$5,$6,$7,'verified','1',$8,$9,$9)`,
    [tid, randomUUID(), cid, `ca_${randomUUID().slice(0, 8)}`, SHOP, oid, "x".repeat(43), p.b.plus(600_000), p.b.now()]);
    return memberDispatch(p.b.deps(), { tenantId: tid, actorId: await p.b.owner(tid) })({
      actionType: CONNECTION_CONNECT_ACTION, target: { tenantId: tid, type: "connection", id: cid },
      approvalReference: { tenantId: tid, id: derivedId(tid, key, "approval") }, idempotencyKey: key,
      payload: { connectionId: cid, toolkit: "shopify", externalAccountId: "1", accountDomain: SHOP, accountLabel: "Shop" },
    });
  };
  const seedTok = async (tid: string, o: { revoked?: boolean; exp?: number } = {}) => {
    const actor = await p.b.owner(tid), now = p.b.now();
    await p.b.svc("INSERT INTO automation_tokens (tenant_id,id,name,scopes,created_by,created_at,expires_at,revoked_at,revoked_by) "
      + "VALUES ($1,$2,'seed','{contacts:propose}',$3,$4,$5,$6,$7)",
    [tid, randomUUID(), actor, p.b.plus(-2 * DAY), o.exp === undefined ? null : p.b.plus(o.exp),
      o.revoked ? now : null, o.revoked ? actor : null]);
  };
  const raceOne = async (fn: () => Promise<unknown>) => {
    const res = await Promise.allSettled([fn(), fn()]);
    expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((res.find((r): r is PromiseRejectedResult => r.status === "rejected")!).reason).toMatchObject(conflict("plan_limit"));
  };

  it("enforces seats, connections (+ add-on/lock), tokens, concurrent races, and READ_ONLY_ALLOWED_ACTIONS", async () => {
    const solo = await p.b.tenant(), comp = await p.b.tenant(); await p.subscribe(solo, { plan: "solo" });
    const ss = await p.planSession(solo), cs = await p.planSession(comp);
    await expect(invite(ss)).resolves.toBeDefined();
    const over = await invite(ss).then(() => null, (e: unknown) => e);
    expect([over, mapError(over).body.error.details]).toMatchObject([planLimit("seats", 2, 2),
      { reason: "plan_limit", resource: "seats", limit: 2, used: 2 }]);
    for (let i = 0; i < 3; i += 1) await expect(invite(cs)).resolves.toBeDefined();

    await p.seedConnection(solo, "gmail", "disconnected", SHOP); await p.seedConnection(solo, "slack", "active", SHOP);
    await expect(connect(solo)).rejects.toMatchObject(planLimit("managedConnections", 1, 1));
    const add = await p.b.tenant(); await p.subscribe(add, { plan: "solo", extra: 1 });
    await p.seedConnection(add, "gmail", "disconnected", SHOP); await p.seedConnection(add, "slack", "active", SHOP);
    await expect(connect(add)).resolves.toBeDefined();
    await expect(connect(add)).rejects.toMatchObject(planLimit("managedConnections", 2, 2));
    const rc = await p.b.tenant(); await p.subscribe(rc, { plan: "solo" }); await raceOne(() => connect(rc));
    expect(await p.b.h.rows("SELECT 1 FROM connections WHERE tenant_id=$1", [rc])).toHaveLength(1);
    const lc = await p.b.tenant(); await p.subscribe(lc, { plan: "solo" });
    await expect(p.waitForPlanLock(lc, () => connect(lc), { waitMs: 400 })).resolves.toBeDefined();

    const st = await p.b.tenant(); await p.subscribe(st, { plan: "studio" });
    await seedTok(st, { revoked: true }); await seedTok(st, { exp: -DAY }); await seedTok(st, { exp: 30 * DAY });
    await expect(p.createToken(st)).resolves.toBeDefined();
    await expect(p.createToken(st)).rejects.toMatchObject(planLimit("automationTokens", 2, 2));
    await expect(p.createToken(solo)).rejects.toMatchObject(planLimit("automationTokens", 0, 0));
    const rt = await p.b.tenant(); await p.subscribe(rt, { plan: "studio" }); await seedTok(rt);
    await raceOne(() => p.createToken(rt));
    expect(await p.b.h.rows("SELECT 1 FROM automation_tokens WHERE tenant_id=$1 AND revoked_at IS NULL", [rt])).toHaveLength(2);

    expect([...READ_ONLY_ALLOWED_ACTIONS].sort()).toEqual([
      "plan.checkout.create", "wallet.topup.create", "suppression.record", "sms.status.record", "sms.reply.record",
      "voice.call.record", "voice.voicemail.record", "transcription.job.complete", "transcription.job.fail",
      "catalog.intake.result", "catalog.intake.fail", "media.variant.stage", "media.variant.fail", "agent.kill",
      "agent.kind.kill", "browser.kill", "agent.run.finish", "agent.run.stall", "agent.kind.run.finish", "agent.cost.warn",
      "member.remove", "connection.disconnect", "calendar.google.disconnect", "automation.token.revoke", "approval.reject",
      "approval.revoke", "inbox.reply.discard", "outreach.campaign.pause", "outreach.prospect.stop",
      "outreach.mailbox.disconnect", "booking.self_cancel", "inbound.email.receive",
      "agent.task.expire", "agent.task.complete", "agent.task.fail", "agent.task.wait", "agent.task.settle", "agent.task.cancel",
      "agent.tenant.stop", "agent.send.discard", "alert.device.remove", "tenant.export",
    ].sort());
    expect(PLAN_CHECKOUT_CREATE_ACTION).toBe("plan.checkout.create");
    const roT = await p.b.tenant();
    await p.b.svc("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) "
      + "VALUES ($1,'studio','month','canceled',$2,$2,$2)", [roT, p.b.now()]);
    await p.b.h.database.db.tenant(roT, async (tx) => {
      for (const a of ["wallet.topup.create", PLAN_CHECKOUT_CREATE_ACTION])
        await expect(planGate(tx, roT, a, p.b.now())).resolves.toBeUndefined();
      for (const a of ["voice.textback.optin", "booking.create"])
        await expect(planGate(tx, roT, a, p.b.now())).rejects.toMatchObject(conflict("plan_read_only"));
    });
  });

  it("handles founding cap 25, Billing Portal, Shopify provider exclusions, and pending checkout settlement", async () => {
    const fT = await p.b.tenant(), invF = (tid: string, invited: boolean) =>
      p.b.h.service((tx) => setFoundingInvite(tx, { tenantId: tid, invited, now: p.b.now() }));
    await invF(fT, true);
    const fv = await p.view(fT);
    expect([fv.foundingInvite, fv.catalog.find((o) => o.plan === "studio")!.foundingPrices])
      .toEqual([true, { month: 6_900, year: 69_000 }]);
    const { started, sub } = await p.subscribe(fT, { plan: "studio" });
    expect([started.checkout.founding, lastForm().form["line_items[0][price]"]])
      .toEqual([true, "price_hub_studio_founding_month"]);
    await p.setSub(sub, "canceled", "customer.subscription.deleted", { ended_at: unix(p.b.now()) });
    expect([await p.planRow(fT), (await p.view(fT)).catalog.find((o) => o.plan === "studio")!.foundingPrices])
      .toMatchObject([{ founding_invite: false, founding_started_at: expect.any(Date) }, null]);
    const sF = await p.b.tenant(); await invF(sF, true);
    expect((await chk(sF, "solo")).checkout.founding).toBe(false);
    const taken = (await p.b.row<{ n: number }>(
      "SELECT count(*)::int AS n FROM tenant_plans WHERE founding_invite OR founding_started_at IS NOT NULL")).n;
    const filler: string[] = [];
    for (let i = taken; i < 25; i += 1) filler.push(await p.b.h.tenant());
    for (const tid of filler) await invF(tid, true);
    await expect(invF(await p.b.h.tenant(), true)).rejects.toMatchObject(conflict("founding_full"));
    for (const tid of filler) await invF(tid, false);

    const pT = await p.b.tenant(), ps = await p.planSession(pT);
    await expect(ps.openBillingPortal()).rejects.toMatchObject(conflict("no_customer"));
    const { customer } = await p.subscribe(pT);
    await expect(ps.openBillingPortal()).resolves.toEqual({ url: expect.stringMatching(/^https:\/\/billing\.stripe\.test\//) });
    expect(p.fake.received.filter((r) => r.path === "/v1/billing_portal/sessions").at(-1)!.form)
      .toEqual({ customer, return_url: PLAN_RETURN_URL });

    const shT = await p.b.tenant();
    await p.b.svc("INSERT INTO tenant_plans (tenant_id,billing_provider,created_at,updated_at) VALUES ($1,'shopify',$2,$2)",
      [shT, p.b.now()]);
    const shS = await p.planSession(shT);
    expect(await shS.getBillingPlan()).toMatchObject({ billingProvider: "shopify", checkoutEnabled: false, portalEnabled: false });
    await expect(chk(shT, "studio")).rejects.toMatchObject(conflict("billing_provider"));
    await expect(shS.openBillingPortal()).rejects.toMatchObject(conflict("billing_provider"));
    const shSub = subscription({ id: stripeId("sub"), customer: stripeId("cus"), tenantId: shT, status: "active", at: p.b.now() });
    p.fake.subscriptions.set(shSub.id, shSub);
    await p.b.svc("INSERT INTO plan_checkouts (tenant_id,id,plan,plan_interval,plan_price_id,success_url,cancel_url,created_by,"
      + "created_at,updated_at) VALUES ($1,$2,'studio','month','price_x','https://a.test/','https://a.test/',$2,$3,$3)",
    [shT, randomUUID(), p.b.now()]);
    await p.b.deliver(p.subEvent("customer.subscription.updated", { ...shSub, metadata: { zs_tenant: shT } }));
    await p.b.svc("UPDATE tenant_plans SET stripe_customer_id=$2 WHERE tenant_id=$1", [shT, shSub.customer]);
    expect([(await p.worker().runOnce()).outcomes, await p.planRow(shT)])
      .toMatchObject([{ not_ours: 1 }, { billing_provider: "shopify", status: "none" }]);

    const swT = await p.b.tenant(), { sub: swSub, started: swSt } = await p.subscribe(swT);
    const swEnd = { ...swSub, status: "canceled", ended_at: unix(p.b.now()) };
    await p.setSub(swSub, "canceled", "customer.subscription.deleted", { ended_at: swEnd.ended_at });
    await p.b.settle(); p.b.adv(SHOPIFY_LINK_CHECKOUT_GATE_MS + 1); await p.linkShop(swT, 9_000_000);
    const swBefore = await p.planRow(swT), reads = () => p.fake.received.filter((r) => r.path.startsWith("/v1/subscriptions/")).length;
    const r0 = reads();
    for (const ev of [p.subEvent("customer.subscription.updated", { ...swEnd, status: "active", metadata: {} }),
      p.invoiceEvent("invoice.payment_failed", { ...swEnd, metadata: {} }, stripeId("in")),
      p.b.event("checkout.session.completed", { id: stripeId("cs"), object: "checkout.session", mode: "subscription",
        status: "complete", customer: swSub.customer, subscription: swSub.id,
        metadata: { zs_tenant: swT, zs_checkout: swSt.checkout.id } }),
      p.subEvent("customer.subscription.updated", { ...swEnd, status: "active" })]) await p.b.deliver(ev);
    expect([(await p.worker().runOnce()).outcomes, reads(), await p.planRow(swT)]).toEqual([{ not_ours: 4 }, r0, swBefore]);

    const pTs = [await p.b.tenant(), await p.b.tenant()], pSt = [await chk(pTs[0]!, "solo"), await chk(pTs[1]!, "solo")];
    p.b.adv(SHOPIFY_LINK_CHECKOUT_GATE_MS + 1); for (const tid of pTs) await p.linkShop(tid, 8_000_000, "kest");
    const ev = (type: string, i: number) => p.b.event(type, { id: stripeId("cs"), object: "checkout.session", mode: "subscription",
      status: type.endsWith("expired") ? "expired" : "complete", customer: null, subscription: null,
      metadata: { zs_tenant: pTs[i], zs_checkout: pSt[i]!.checkout.id } });
    await p.b.deliver(ev("checkout.session.expired", 0)); await p.b.deliver(ev("checkout.session.completed", 1));
    expect([(await p.worker().runOnce()).outcomes, (await p.checkoutRow(pTs[0]!, pSt[0]!.checkout.id)).status,
      (await p.checkoutRow(pTs[1]!, pSt[1]!.checkout.id)).status]).toEqual([{ not_ours: 2 }, "expired", "completed"]);
    for (const tid of pTs) expect(await p.planRow(tid)).toMatchObject({ billing_provider: "shopify", status: "none" });
  });

  it("isolates plan tables across tenants, denies runtime writes, and checks plan_invoices_paid_state", async () => {
    const { a, b: o } = p.b.h.fixture; await p.b.owner(a.tenantId);
    const { started, sub } = await p.subscribe(a.tenantId), invId = stripeId("in");
    await delRun(p.invoiceEvent("invoice.paid", sub, invId));
    const rd = (tid: string, sql: string, args: unknown[] = []) =>
      p.b.h.database.db.tenant(tid, async (tx) => (await tx.query(sql, args)).rows);
    for (const t of ["tenant_plans", "plan_subscriptions", "plan_checkouts", "plan_invoices"]) {
      expect(await rd(a.tenantId, `SELECT tenant_id FROM ${t}`), t).toHaveLength(1);
      expect(await rd(o.tenantId, `SELECT tenant_id FROM ${t}`), t).toEqual([]);
      expect(await rd(o.tenantId, `SELECT tenant_id FROM ${t} WHERE tenant_id=$1`, [a.tenantId]), t).toEqual([]);
    }
    expect(await p.view(o.tenantId)).toMatchObject({ status: "none", plan: null });
    await expectDenied((sql, args) => p.b.asTenant(a.tenantId, sql, args), [
      ["UPDATE tenant_plans SET read_only_after=NULL, status='active' WHERE tenant_id=$1", [a.tenantId]],
      ["UPDATE tenant_plans SET founding_invite=true WHERE tenant_id=$1", [a.tenantId]],
      ["UPDATE tenant_plans SET billing_provider='shopify', shopify_shop_id='gid://shopify/Shop/1', "
        + "shopify_shop_domain='a.myshopify.com' WHERE tenant_id=$1", [a.tenantId]],
      ["UPDATE tenant_plans SET shopify_synced_at=now(), shopify_sync_failures=0, "
        + "shopify_next_sync_at=NULL WHERE tenant_id=$1", [a.tenantId]],
      ["INSERT INTO plan_subscriptions (tenant_id,provider,id,status,plan,plan_interval,started_at,status_since,"
        + "created_at,updated_at) VALUES ($1,'shopify','gid://shopify/Shop/1','active','pro','month',now(),now(),now(),now())",
      [a.tenantId]],
      ["INSERT INTO tenant_plans (tenant_id,created_at,updated_at) VALUES ($1,now(),now())", [o.tenantId]],
      ["UPDATE plan_subscriptions SET status='active' WHERE id=$1", [sub.id]],
      ["DELETE FROM plan_subscriptions WHERE id=$1", [sub.id]], ["UPDATE plan_invoices SET status='paid' WHERE id=$1", [invId]],
      ["UPDATE plan_checkouts SET status='pending', founding=true WHERE id=$1", [started.checkout.id]],
      ["DELETE FROM plan_checkouts WHERE id=$1", [started.checkout.id]],
      ["INSERT INTO plan_checkouts (tenant_id,id,plan,plan_interval,plan_price_id,success_url,cancel_url,created_by,"
        + "created_at,updated_at) VALUES ($1,$2,'solo','month','price_x','https://a.test/','https://a.test/',$2,now(),now())",
      [o.tenantId, randomUUID()]],
    ]);
    const t = await p.b.tenant(), { sub: s2 } = await p.subscribe(t);
    const ins = "INSERT INTO plan_invoices (tenant_id,id,stripe_subscription_id,status,paid_at,created_at,updated_at) "
      + "VALUES ($1,$2,$3,$4,$5,now(),now())";
    await expect(p.b.asTenant(t, ins, [t, stripeId("in"), s2.id, "failed", null])).rejects.toMatchObject({ code: "42501" });
    for (const [st, at] of [["paid", null], ["failed", p.b.now()], ["resolved", p.b.now()]] as const)
      await expect(p.b.svc(ins, [t, stripeId("in"), s2.id, st, at]))
        .rejects.toMatchObject({ code: "23514", constraint: "plan_invoices_paid_state" });
    await p.b.svc(ins, [t, stripeId("in"), s2.id, "paid", p.b.now()]);
    await p.b.svc(ins, [t, stripeId("in"), s2.id, "failed", null]);
  });
});

describe("plan features follow runtime facts (PL-26)", () => {
  const SLOT = 900, ALL = ["followup", "templated", "delivery_email", "delivery_sms"] as const;
  const allLive = async () => { for (const r of ALL) await p.beat(r, 0, 2 * SLOT); };
  const noRunners = () => p.b.svc("UPDATE runner_heartbeats SET beat_at = beat_at - interval '10 years'");
  const states = (v: { features?: readonly { kind: string; state: string; offReason: string | null }[] | undefined }) =>
    Object.fromEntries((v.features ?? []).map((f) => [f.kind, f.offReason ?? f.state]));
  const fs = async (tid: string) => states(await p.view(tid, { features: true }));
  const equip = (tid: string, parts: { sms?: boolean; page?: boolean } = { sms: true, page: true }) => p.b.h.service(async (tx) => {
    const at = p.b.now(), ph = `+1555${String(Math.floor(Math.random() * 9_000_000) + 1_000_000)}`;
    if (parts.sms) await tx.query("INSERT INTO sms_numbers (tenant_id,phone_number,created_at,updated_at) VALUES ($1,$2,$3,$3) "
      + "ON CONFLICT DO NOTHING", [tid, ph, at]);
    if (parts.page) await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at) "
      + "VALUES ($1,$2,'Book',true,'v1',$3)", [tid, randomUUID(), at]);
  });
  const wording = async (tid: string, i: { ch?: "email" | "sms"; approve?: boolean | number } = {}) => {
    const t = await createTemplateSession({ db: p.b.h.database.db, clock: p.b.h.clock, generateId: randomUUID },
      { tenantId: tid, actorId: await p.b.owner(tid) });
    const ch = i.ch ?? "email", s = await t.getTemplate("appointment_reminder");
    await t.createRevision("appointment_reminder", {
      expectedRevision: s.currentRevision, channel: ch, subject: ch === "sms" ? null : "A note from {business_name}",
      body: "Hi {customer_first_name}, see you {booking_start_local} at {business_name}. Change it: {booking_link}", timingHours: 24,
    }, randomUUID());
    if (i.approve === false) return;
    const rev = (await t.getTemplate("appointment_reminder")).revisions[0]!;
    await t.approveTemplate("appointment_reminder", { revision: rev.revision, contentDigest: rev.contentDigest,
      ...(typeof i.approve === "number" ? { expiresInMinutes: i.approve } : {}) }, randomUUID());
  };
  const studio = async () => {
    const tid = await p.b.tenant(); await p.subscribe(tid, { plan: "studio" }); await p.b.settle(); await p.worker().runOnce();
    return tid;
  };
  afterEach(noRunners);

  it("checks opt-in, switches/kills/pause, isolation, heartbeats, quiet hours, and zero budget", async () => {
    const t = await studio(), other = await p.b.tenant(), plain = await p.view(t);
    expect([plain.features, plain.catalog.every((o) => o.features === undefined)]).toEqual([undefined, true]);
    await allLive(); const b0 = await p.view(t, { features: true });
    expect([states(b0), states({ features: b0.catalog.find((o) => o.plan === "pro")!.features }),
      b0.catalog.find((o) => o.plan === "solo")!.features!.map((f) => f.kind)]).toEqual([
      { appointment_reminder: "disabled", review_request: "disabled", inquiry_followup: "disabled" },
      { appointment_reminder: "disabled", review_request: "disabled", inquiry_followup: "disabled", missed_call_textback: "disabled" },
      ["appointment_reminder", "review_request", "inquiry_followup"]]);
    await p.setAgent(t, "inquiry_followup", { enabled: true }); await p.setAgent(t, "appointment_reminder", { enabled: true });
    await wording(t); await equip(t); const on = await p.view(t, { features: true });
    expect([states(on), states({ features: on.catalog.find((o) => o.plan === "studio")!.features }),
      (await fs(other)).inquiry_followup]).toEqual([
      { appointment_reminder: "included", review_request: "disabled", inquiry_followup: "included" }, states(on), "disabled"]);
    await p.setAgent(t, "inquiry_followup", { enabled: true, killed: true });
    expect(await fs(t)).toMatchObject({ inquiry_followup: "stopped", appointment_reminder: "included" });
    await p.b.svc("UPDATE agent_global_switch SET killed=true, note='test', updated_at=$1 WHERE id", [p.b.now()]);
    try { expect((await p.view(t, { features: true })).features!.every((f) => f.state === "off" && f.offReason === "paused")).toBe(true); }
    finally { await p.b.svc("UPDATE agent_global_switch SET killed=false, note=NULL, updated_at=$1 WHERE id", [p.b.now()]); }

    await noRunners();
    const h = await studio();
    await p.setAgent(h, "inquiry_followup", { enabled: true }); await p.setAgent(h, "appointment_reminder", { enabled: true });
    await wording(h); await equip(h);
    expect(await fs(h)).toMatchObject({ inquiry_followup: "not_running", appointment_reminder: "not_running" });
    for (const [r, age, want] of [
      ["followup", 0, { inquiry_followup: "included", appointment_reminder: "not_running" }],
      ["templated", 0, { appointment_reminder: "not_running" }], ["delivery_email", 0, { appointment_reminder: "included" }],
      ["followup", 2 * SLOT - 1, { inquiry_followup: "included" }],
      ["followup", 2 * SLOT + 1, { inquiry_followup: "not_running" }]] as const) {
      await p.beat(r, age, 2 * SLOT); expect(await fs(h)).toMatchObject(want);
    }
    await wording(h, { ch: "sms" }); expect((await fs(h)).appointment_reminder).toBe("not_running");
    await p.beat("delivery_sms"); expect((await fs(h)).appointment_reminder).toBe("included");

    await allLive(); await wording(h);
    const m = p.b.now().getUTCHours() * 60 + p.b.now().getUTCMinutes(), q: [number, number] = [(m + 1410) % 1440, (m + 30) % 1440];
    for (const k of ["inquiry_followup", "appointment_reminder"]) await p.setAgent(h, k, { enabled: true, quiet: q });
    expect(await fs(h)).toMatchObject({ inquiry_followup: "quiet_hours", appointment_reminder: "quiet_hours" });
    for (const k of ["inquiry_followup", "appointment_reminder"]) await p.setAgent(h, k, { enabled: true, budget: 0 });
    expect(await fs(h)).toMatchObject({ inquiry_followup: "no_budget", appointment_reminder: "included" });
  });

  it("checks approvals, missing setup, voice textback, read-only, demotion lock, and repeatable read", async () => {
    const t = await studio(), ar = async (tid: string) => (await fs(tid)).appointment_reminder;
    await allLive(); await equip(t); await p.setAgent(t, "appointment_reminder", { enabled: true });
    expect(await ar(t)).toBe("not_approved");
    for (const [opt, adv, want] of [[{ approve: false }, 0, "not_approved"], [{ approve: 60 }, 0, "included"],
      [null, 61 * 60_000, "not_approved"], [{ approve: 600 }, 0, "included"],
      [{ approve: false }, 0, "not_approved"], [{ approve: 600 }, 0, "included"]] as const) {
      if (adv) { p.b.adv(adv); await allLive(); }
      if (opt) { await wording(t, opt); if (opt.approve === 600) await allLive(); }
      expect(await ar(t)).toBe(want);
    }
    await p.b.svc("UPDATE approvals SET status='revoked', revoked_by=$2, revoked_at=$3 WHERE tenant_id=$1 "
      + "AND id IN (SELECT standing_approval_id FROM message_template_revisions WHERE tenant_id=$1)", [t, await p.b.owner(t), p.b.now()]);
    expect(await ar(t)).toBe("not_approved");

    const s2 = await studio(); await allLive(); await p.setAgent(s2, "appointment_reminder", { enabled: true });
    await wording(s2, { ch: "sms" }); expect(await ar(s2)).toBe("missing_setup");
    await equip(s2, { sms: true }); expect(await ar(s2)).toBe("missing_setup");
    await equip(s2, { page: true }); expect(await ar(s2)).toBe("included");
    await p.b.svc("UPDATE booking_pages SET published=false WHERE tenant_id=$1", [s2]); expect(await ar(s2)).toBe("missing_setup");
    await p.b.svc("UPDATE booking_pages SET published=true WHERE tenant_id=$1", [s2]);
    await p.b.svc("DELETE FROM sms_numbers WHERE tenant_id=$1", [s2]);
    await wording(s2, { ch: "email" }); expect(await ar(s2)).toBe("included");

    const vT = await p.b.tenant();
    await p.subscribe(vT, { plan: "pro" }); await p.b.settle(); await p.worker().runOnce(); await allLive();
    const mc = async (wh = true) => states(await (await p.planSession(vT, { voiceWebhook: wh }))
      .getBillingPlan({ features: true })).missed_call_textback;
    expect(await mc()).toBe("disabled"); await seedVoice(vT, false); expect(await mc()).toBe("disabled");
    await p.b.svc("UPDATE voice_numbers SET textback_enabled=true WHERE tenant_id=$1", [vT]);
    expect([await mc(), await mc(false)]).toEqual(["included", "not_running"]);
    await p.b.svc("UPDATE runner_heartbeats SET beat_at = beat_at - interval '10 years' WHERE runner='delivery_sms'");
    expect(await mc()).toBe("not_running"); await p.beat("delivery_sms");
    await p.b.svc("UPDATE voice_numbers SET textback_enabled=false WHERE tenant_id=$1", [vT]);
    expect(await mc()).toBe("disabled");
    for (const tbl of ["voice_numbers", "sms_numbers"]) await p.b.svc(`DELETE FROM ${tbl} WHERE tenant_id=$1`, [vT]);
    expect(await mc()).toBe("disabled");

    const roT = await p.b.tenant(), { sub } = await p.subscribe(roT, { plan: "studio" });
    await allLive(); await p.setAgent(roT, "appointment_reminder", { enabled: true }); await wording(roT); await equip(roT);
    p.fake.subscriptions.set(sub.id, { ...sub, status: "past_due" }); await p.failInv(sub); p.b.adv(8 * DAY); await allLive();
    const ro = await p.view(roT, { features: true });
    expect([ro.readOnly, ro.features!.every((f) => f.state === "off" && f.offReason === "read_only"),
      states({ features: ro.catalog.find((o) => o.plan === "studio")!.features }).appointment_reminder])
      .toEqual([true, true, "included"]);

    const d = await studio(); await allLive(); const actorId = await p.b.owner(d); await p.b.session(d, { role: "owner" });
    const admin = await p.b.h.database.pool.connect();
    try {
      await admin.query("BEGIN"); await lockMembership(admin as unknown as Transaction, d, "exclusive");
      await admin.query("UPDATE tenant_members SET role='staff' WHERE tenant_id=$1 AND user_id=$2", [d, actorId]);
      const s = await createSession({ db: p.b.h.database.db, clock: p.b.h.clock, generateId: randomUUID,
        billing: { stripe: p.b.stripe.client, plans: plansClient(p.fake.url) } }, { tenantId: d, actorId });
      const res = s.getBillingPlan({ features: true }).then(() => "read" as const, (e: { code?: string }) => e.code);
      await new Promise((r) => setTimeout(r, 300)); await admin.query("COMMIT"); expect(await res).toBe("TenantDenied");
    } finally { admin.release(); }

    const rr = await studio(); await allLive(); await p.setAgent(rr, "inquiry_followup", { enabled: true });
    const levels: string[] = [];
    const spied = { ...p.b.h.database.db, tenant: <T,>(id: string, w: (tx: Transaction) => Promise<T>, o?: TransactionOptions) =>
      p.b.h.database.db.tenant(id, (tx) => { levels.push(o?.isolation ?? "read committed"); return w(tx); }, o) };
    const view = await (await createSession({ db: spied, clock: p.b.h.clock, generateId: randomUUID,
      billing: { stripe: p.b.stripe.client, plans: plansClient(p.fake.url) } },
    { tenantId: rr, actorId: await p.b.owner(rr) })).getBillingPlan({ features: true });
    expect([levels, states(view).inquiry_followup]).toEqual([["repeatable read"], "included"]);
  });
});
