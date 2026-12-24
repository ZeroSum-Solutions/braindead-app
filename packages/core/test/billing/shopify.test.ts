// Shopify-billed tenants (plans.md PL-15..PL-19) on local Postgres with a loopback fake Partner API.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FREE_PLAN_LIMITS, PLAN_CATALOG } from "@zs/contracts";
import {
  createSession, createShopifyPlanSync, createShopifySubscriptionReader, markSelfSignup, setShopifyBilling, SHOPIFY_LINK_CHECKOUT_GATE_MS,
  SHOPIFY_PLAN_KEYS, ShopifyPartnerError, type ShopifySubscriptionReader,
} from "../../src/index.js";
import { planStanding, type PlanStandingRow } from "../../src/billing/plan-gate.js";
import { conflict, createBillingHarness, DAY, type BillingHarness } from "./helpers.js";
import { stubPlans } from "./plan-helpers.js";

const TOKEN = ["shppa", "f".repeat(32)].join("_");
const H = Object.fromEntries(SHOPIFY_PLAN_KEYS.map((k) => [k, k.replaceAll("_", "-")])) as
  Record<(typeof SHOPIFY_PLAN_KEYS)[number], string>;
let b: BillingHarness;
beforeAll(async () => { b = await createBillingHarness(); });
afterEach(async () => { await b.settle(); });
afterAll(async () => { await b?.close(); });

let seq = 7_000_000 + Math.floor(Math.random() * 1_000_000);
const newShop = () => { seq += 1; return { id: `gid://shopify/Shop/${seq}`, domain: `halden-${seq}.myshopify.com` }; };
type Contract = {
  billingPeriod?: string; trialEndsAt?: Date | null; cycleEnd?: Date | null;
  cancelAtEndOfCycle?: boolean; handles?: string[]; shopId?: string;
};
type Failure = { status?: number; body?: unknown; throws?: boolean; cut?: boolean; before?: () => Promise<unknown>; answer?: boolean };

function fakePartner() {
  const contracts = new Map<string, Contract | null>(), failures: Failure[] = [];
  const requests: Array<{ url: string; headers: Record<string, string>; body: { variables: { appId: string; shopId: string } } }> = [];
  const json = (d: unknown, status = 200) =>
    new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });
  const fetch: typeof globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
    const q = failures.shift(); if (q?.before) await q.before();
    const f = q?.answer ? undefined : q;
    if (f?.throws) throw new TypeError("fetch failed");
    if (f?.cut) return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"data":')); c.error(new DOMException("aborted", "AbortError")); },
    }), { status: 200, headers: { "content-type": "application/json" } });
    if (f?.status !== undefined && f.status >= 300 && f.status < 400)
      return new Response(null, { status: f.status, headers: { location: "https://elsewhere.example.test/" } });
    if (f) return json(f.body ?? {}, f.status ?? 200);
    const id = body.variables.shopId as string, found = contracts.get(id);
    return json({ data: { activeSubscription: found ? {
      shop: { id: found.shopId ?? id }, billingPeriod: found.billingPeriod ?? "EVERY_30_DAYS",
      cancelAtEndOfCycle: found.cancelAtEndOfCycle ?? false, trialEndsAt: found.trialEndsAt ? found.trialEndsAt.toISOString() : null,
      currentBillingCycle: found.cycleEnd === null ? null : { endTime: (found.cycleEnd ?? b.plus(30 * DAY)).toISOString() },
      items: (found.handles ?? [H.hub_studio]).map((handle) => ({ handle })),
    } : null } });
  }) as typeof globalThis.fetch;
  return { contracts, failures, requests, fetch };
}

let partner = fakePartner();
const cfg = (baseUrl = "https://partners.example.test") =>
  ({ partnerId: "5300652", token: TOKEN, appId: "444984655873", planHandles: H, baseUrl });
const reader = (): ShopifySubscriptionReader => createShopifySubscriptionReader({ config: cfg(), fetch: partner.fetch });
const reports: Array<{ tenantId: string; outcome: string }> = [];
const sync = (o: { sleep?: (ms: number) => Promise<void>; service?: typeof b.h.service } = {}) => createShopifyPlanSync({
  service: o.service ?? b.h.service, clock: b.h.clock, reader: reader(), limit: 100, graceDays: 7,
  sleep: o.sleep ?? (async () => {}), report: (e) => reports.push(e),
});
const plan = async (tid: string) => (await b.h.rows<Record<string, any>>("SELECT * FROM tenant_plans WHERE tenant_id=$1", [tid]))[0];
const shopRow = async (tid: string, id: string) =>
  (await b.h.rows<Record<string, any>>("SELECT * FROM plan_subscriptions WHERE tenant_id=$1 AND id=$2", [tid, id]))[0];
const link = (tid: string, shop: { id: string; domain: string } | null) =>
  b.h.service((tx) => setShopifyBilling(tx, { tenantId: tid, shop, now: b.now(), graceDays: 7 }));
const makeDueOnly = async (tids: string[]) => {
  await b.svc("UPDATE tenant_plans SET shopify_next_sync_at=$1 WHERE billing_provider='shopify' AND shopify_shop_id IS NOT NULL",
    [b.plus(365 * DAY)]);
  await b.svc("UPDATE tenant_plans SET shopify_next_sync_at=NULL WHERE tenant_id=ANY($1::uuid[])", [tids]);
};
const syncT = async (tid: string) => { await makeDueOnly([tid]); return sync().runOnce(); };
const linked = async (c?: Contract | null) => {
  partner = fakePartner();
  const tid = await b.tenant(), shop = newShop();
  await link(tid, shop);
  if (c !== undefined) partner.contracts.set(shop.id, c);
  return { tid, shop };
};
const duePair = async (handle = H.hub_solo) => {
  partner = fakePartner();
  const tids = [await b.tenant(), await b.tenant()].sort(), shops: Array<{ id: string; domain: string }> = [];
  for (const tid of tids) { const s = newShop(); shops.push(s); await link(tid, s); partner.contracts.set(s.id, { handles: [handle] }); }
  await makeDueOnly(tids);
  return { tids, shops };
};

describe("Partner API reader (PL-18)", () => {
  const sid = "gid://shopify/Shop/123";
  it("queries activeSubscription with Partner token and parses contract", async () => {
    partner = fakePartner();
    const shop = newShop(), trial = b.plus(14 * DAY);
    partner.contracts.set(shop.id, { billingPeriod: "ANNUAL", trialEndsAt: trial, cycleEnd: null, handles: [H.hub_pro] });
    expect(await reader().active(shop.id)).toEqual({ shopId: shop.id, billingPeriod: "ANNUAL", trialEndsAt: trial,
      cycleEnd: null, cancelAtEndOfCycle: false, handles: [H.hub_pro] });
    const sent = partner.requests[0]!;
    expect([sent.url, sent.headers["X-Shopify-Access-Token"], sent.body.variables])
      .toEqual(["https://partners.example.test/5300652/api/2026-10/graphql.json", TOKEN,
        { appId: "gid://shopify/App/444984655873", shopId: shop.id }]);
    expect(await reader().active(newShop().id)).toBeNull();
  });

  it.each([
    ["throw", { throws: true }, true], ["429", { status: 429 }, true], ["503", { status: 503 }, true],
    ["rate-limit gql", { status: 200, body: { errors: [{ message: "Too many requests" }] } }, true],
    ["shop missing", { status: 200, body: { errors: [{ message: "Shop not found" }] } }, false],
    ["401", { status: 401, body: { errors: "unauthorized" } }, true],
    ["incomplete", { status: 200, body: { data: { activeSubscription: { shop: { id: sid } } } } }, false],
    ["non-list errors", { status: 200, body: { data: { activeSubscription: null }, errors: { message: "err" } } }, false],
    ["token echo", { status: 200, body: { errors: [{ message: `bad ${TOKEN} prtapi_${"a".repeat(32)}` }] } }, false],
    ["cut body", { cut: true }, true], ["302", { status: 302 }, true],
    ["oversized", { status: 200, body: { data: { activeSubscription: null }, pad: "x".repeat(70_000) } }, false],
  ] as Array<[string, Failure, boolean]>)("never treats %s as no contract (stopPass=%s) and redacts", async (_, f, stopPass) => {
    partner = fakePartner(); partner.failures.push(f);
    const err = await reader().active(sid).catch((c: unknown) => c);
    expect(err).toBeInstanceOf(ShopifyPartnerError);
    expect((err as ShopifyPartnerError).stopPass).toBe(stopPass);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).not.toMatch(/prtapi_|f{24}/);
  });

  it("rejects mismatched shop ID and non-HTTPS non-loopback Partner origins", async () => {
    partner = fakePartner(); const shop = newShop();
    partner.contracts.set(shop.id, { shopId: newShop().id });
    await expect(reader().active(shop.id)).rejects.toThrow(/another shop/);
    for (const u of ["http://partners.example.test", "https://user:pw@partners.example.test", "https://partners.example.test/proxy"])
      expect(() => createShopifySubscriptionReader({ config: cfg(u) })).toThrow();
    expect(() => createShopifySubscriptionReader({ config: cfg("http://127.0.0.1:9") })).not.toThrow();
  });
});

describe("linking and sync pass (PL-17, PL-18)", () => {
  it("validates, enforces ownership/Stripe gates, and clears only once no Shopify plan holds", async () => {
    const { tid, shop } = await linked(), other = await b.tenant();
    await expect(link(tid, { id: "gid://shopify/Shop/x", domain: shop.domain })).rejects.toMatchObject(conflict("shop_invalid"));
    await expect(link(tid, { id: shop.id, domain: "halden.example.com" })).rejects.toMatchObject(conflict("shop_invalid"));
    expect(await link(tid, { id: shop.id, domain: shop.domain.toUpperCase() })).toEqual({ billingProvider: "shopify", shopId: shop.id });
    expect(await plan(tid)).toMatchObject({ billing_provider: "shopify", shopify_shop_id: shop.id,
      shopify_shop_domain: shop.domain, status: "none" });
    await expect(link(other, shop)).rejects.toMatchObject(conflict("shop_taken"));
    partner.contracts.set(shop.id, { handles: [H.hub_studio] }); await syncT(tid);
    expect(await plan(tid)).toMatchObject({ status: "active", plan: "studio" });
    await expect(link(tid, null)).rejects.toMatchObject(conflict("shopify_plan_active"));
    await expect(link(tid, newShop())).rejects.toMatchObject(conflict("shopify_plan_active"));
    partner.contracts.set(shop.id, null); await syncT(tid);
    expect(await link(tid, null)).toEqual({ billingProvider: "stripe", shopId: null });
    expect(await plan(tid)).toMatchObject({ billing_provider: "stripe", shopify_shop_id: null, shopify_shop_domain: null });
    await expect(link(other, shop)).rejects.toMatchObject(conflict("shop_taken"));

    const st = await b.tenant(), at = b.now();
    await b.svc("INSERT INTO plan_subscriptions (tenant_id,provider,id,status,plan,plan_interval,started_at,status_since,"
      + "created_at,updated_at) VALUES ($1,'stripe',$2,'past_due','solo','month',$3,$3,$3,$3)",
    [st, `sub_${randomUUID().replaceAll("-", "")}`, at]);
    await expect(link(st, newShop())).rejects.toMatchObject(conflict("stripe_plan_active"));
    await b.svc("UPDATE plan_subscriptions SET status='canceled', ended_at=$2 WHERE tenant_id=$1", [st, at]);
    await b.svc("INSERT INTO plan_checkouts (tenant_id,id,plan,plan_interval,plan_price_id,success_url,cancel_url,created_by,"
      + "created_at,updated_at) VALUES ($1,$2,'studio','month','price_x','https://a.test/','https://a.test/',$2,$3,$3)",
    [st, randomUUID(), at]);
    await expect(link(st, newShop())).rejects.toMatchObject(conflict("stripe_plan_active"));
    b.adv(SHOPIFY_LINK_CHECKOUT_GATE_MS + 1); await b.startTopUp(st, 2_500);
    await expect(link(st, newShop())).rejects.toMatchObject(conflict("stripe_plan_active"));
    b.adv(7 * DAY); await expect(link(st, newShop())).rejects.toMatchObject(conflict("stripe_plan_active"));
    await b.svc("UPDATE wallet_topups SET status='expired' WHERE tenant_id=$1", [st]);
    await expect(link(st, newShop())).resolves.toMatchObject({ billingProvider: "shopify" });
  });

  it("stores trial then active, keeps plan on mismatch, and ends/restarts cleanly", async () => {
    const { tid, shop } = await linked(), trial = b.plus(14 * DAY);
    partner.contracts.set(shop.id, { billingPeriod: "ANNUAL", trialEndsAt: trial, cycleEnd: null, handles: ["other", H.hub_pro] });
    expect(await syncT(tid)).toMatchObject({ checked: 1, outcomes: { plan_synced: 1 }, stopped: false });
    expect([await shopRow(tid, shop.id), await plan(tid)]).toMatchObject([
      { provider: "shopify", status: "trialing", plan: "pro", plan_interval: "year", extra_connections: 0 },
      { status: "trialing", plan: "pro", plan_interval: "year", trial_end: trial, stripe_subscription_id: null,
        read_only_after: null, shopify_sync_failures: 0, shopify_synced_at: b.now() }]);
    b.adv(15 * DAY); const cycleEnd = b.plus(365 * DAY);
    partner.contracts.set(shop.id, { billingPeriod: "ANNUAL", trialEndsAt: trial, cycleEnd,
      cancelAtEndOfCycle: true, handles: [H.hub_pro] });
    await syncT(tid);
    expect(await plan(tid)).toMatchObject({ status: "active", plan: "pro", current_period_end: cycleEnd, cancel_at_period_end: true });

    const m = await linked({ handles: ["mystery"] }); reports.length = 0;
    expect([(await syncT(m.tid)).outcomes, reports, await plan(m.tid)]).toMatchObject([
      { mismatch: 1 }, [{ tenantId: m.tid, outcome: "mismatch" }], { status: "none", plan: null }]);
    partner.contracts.set(m.shop.id, { handles: [H.hub_solo] }); await syncT(m.tid);
    partner.contracts.set(m.shop.id, { billingPeriod: "EVERY_90_DAYS", handles: [H.hub_pro] });
    expect([(await syncT(m.tid)).outcomes, await plan(m.tid)])
      .toMatchObject([{ mismatch: 1 }, { plan: "solo", plan_interval: "month" }]);

    const g = await linked();
    expect([(await syncT(g.tid)).outcomes, await shopRow(g.tid, g.shop.id)]).toEqual([{ no_contract: 1 }, undefined]);
    partner.contracts.set(g.shop.id, { handles: [H.hub_studio_founding] }); await syncT(g.tid);
    const start0 = (await shopRow(g.tid, g.shop.id))!.started_at;
    b.adv(DAY); partner.contracts.set(g.shop.id, null); await syncT(g.tid);
    const ended = b.now();
    expect([await shopRow(g.tid, g.shop.id), await plan(g.tid)]).toMatchObject([
      { status: "canceled", ended_at: ended, status_since: ended },
      { status: "canceled", read_only_after: ended, founding_started_at: start0 }]);
    expect((await b.row<{ ro: boolean }>("SELECT read_only_after <= $2 AS ro FROM tenant_plans WHERE tenant_id=$1",
      [g.tid, ended])).ro).toBe(true);
    partner.contracts.set(g.shop.id, { handles: ["mystery"] });
    expect([(await syncT(g.tid)).outcomes, await shopRow(g.tid, g.shop.id)])
      .toMatchObject([{ mismatch: 1 }, { status: "canceled", plan: "studio", founding: true }]);
    b.adv(DAY); partner.contracts.set(g.shop.id, { handles: [H.hub_studio] }); await syncT(g.tid);
    expect([await shopRow(g.tid, g.shop.id), await plan(g.tid)]).toMatchObject([
      { status: "active", started_at: b.now(), ended_at: null }, { status: "active", founding: false, read_only_after: null }]);
  });

  it("gives a merchant's own hub Solo on its trial, and Free from the first read that finds no contract (PL-28)", async () => {
    const { tid, shop } = await linked({ trialEndsAt: b.plus(14 * DAY), handles: [H.hub_solo] });
    await b.h.service((tx) => markSelfSignup(tx, { tenantId: tid, now: b.now() }));
    const standing = async () => planStanding((await plan(tid)) as PlanStandingRow, b.now());
    expect(await standing()).toMatchObject({ source: "free", limits: FREE_PLAN_LIMITS });
    await syncT(tid);
    expect(await standing()).toMatchObject({ source: "plan", limits: PLAN_CATALOG.solo.limits });
    partner.contracts.set(shop.id, null); await syncT(tid);
    expect(await standing()).toMatchObject({ source: "free", limits: FREE_PLAN_LIMITS, readOnly: false });
  });

  it("backs off failures, stops on 429, honors deadlines, skips stale/backed-off runs, and survives 55P03", async () => {
    const { tids: [f0, f1], shops: [s0, s1] } = await duePair();
    await syncT(f0!); b.adv(1_000); await syncT(f1!); await makeDueOnly([f0!, f1!]);
    const before = (await plan(f0!))!;
    partner.failures.push({ status: 200, body: { errors: [{ message: "Shop not found" }] } });
    partner.contracts.set(s1!.id, null);
    expect(await sync().runOnce()).toEqual({ checked: 2, outcomes: { error: 1, no_contract: 1 }, stopped: false });
    expect([await plan(f0!), (await shopRow(f0!, s0!.id))!.status]).toMatchObject([
      { status: "active", shopify_synced_at: before.shopify_synced_at, shopify_sync_failures: 1,
        shopify_next_sync_at: b.plus(60_000) }, "active"]);
    await makeDueOnly([f0!]); await b.svc("UPDATE tenant_plans SET shopify_next_sync_at=$2 WHERE tenant_id=$1", [f0, b.plus(60_000)]);
    expect((await sync().runOnce()).checked).toBe(0);
    b.adv(60_000); partner.failures.push({ status: 429 });
    expect(await sync().runOnce()).toEqual({ checked: 1, outcomes: { error: 1 }, stopped: true });
    expect(await plan(f0!)).toMatchObject({ shopify_sync_failures: 2, shopify_next_sync_at: b.plus(120_000) });
    b.adv(120_000); await sync().runOnce();
    expect(await plan(f0!)).toMatchObject({ shopify_sync_failures: 0, shopify_next_sync_at: null, shopify_synced_at: b.now() });

    await duePair();
    const runDl = (d: Date, sleep?: (ms: number) => Promise<void>) => sync(sleep ? { sleep } : {}).runOnce({ deadline: d });
    expect([await runDl(b.now()), partner.requests.length]).toEqual([{ checked: 0, outcomes: {}, stopped: false }, 0]);
    expect([await runDl(b.plus(2_200), async (ms) => { b.adv(ms); }), partner.requests.length])
      .toEqual([{ checked: 1, outcomes: { plan_synced: 1 }, stopped: false }, 1]);

    const st = await linked({ handles: [H.hub_solo] }), newer = b.plus(5);
    const other = () => b.svc("UPDATE tenant_plans SET shopify_synced_at=$2, shopify_sync_failures=0, "
      + "shopify_next_sync_at=NULL WHERE tenant_id=$1", [st.tid, newer]);
    partner.failures.push({ before: other, answer: true });
    expect([(await syncT(st.tid)).outcomes, await shopRow(st.tid, st.shop.id)]).toEqual([{ skipped: 1 }, undefined]);
    await b.svc("UPDATE tenant_plans SET shopify_synced_at=NULL WHERE tenant_id=$1", [st.tid]);
    partner.failures.push({ before: other, status: 200, body: { errors: [{ message: "Shop not found" }] } });
    expect([(await syncT(st.tid)).outcomes, await plan(st.tid)])
      .toMatchObject([{ error: 1 }, { shopify_synced_at: newer, shopify_sync_failures: 0, shopify_next_sync_at: null }]);

    const bo = (tid: string) => b.svc("UPDATE tenant_plans SET shopify_sync_failures=1, shopify_next_sync_at=$2 WHERE tenant_id=$1",
      [tid, b.plus(60_000)]);
    const p1 = await duePair(); partner.failures.push({ before: () => bo(p1.tids[1]!), answer: true });
    expect([await sync().runOnce(), partner.requests.length]).toEqual([{ checked: 1, outcomes: { plan_synced: 1, skipped: 1 },
      stopped: false }, 1]);
    const p2 = await duePair(), pauses: number[] = [];
    expect([await sync({ sleep: async (ms) => { pauses.push(ms); await bo(p2.tids[1]!); } }).runOnce(), pauses, partner.requests.length])
      .toEqual([{ checked: 1, outcomes: { plan_synced: 1, skipped: 1 }, stopped: false }, [500], 1]);

    const p3 = await duePair(); let calls = 0;
    const lockFail: typeof b.h.service = (w) => {
      calls += 1; return calls === 3 ? Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" })) : b.h.service(w);
    };
    expect(await sync({ service: lockFail }).runOnce()).toEqual({ checked: 2, outcomes: { error: 1, plan_synced: 1 }, stopped: false });
    expect([await plan(p3.tids[0]!), await plan(p3.tids[1]!)]).toMatchObject([
      { shopify_sync_failures: 1, shopify_next_sync_at: expect.any(Date) }, { plan: "solo", shopify_sync_failures: 0 }]);
  });
});

describe("links that race and Shopify plan view (PL-15, PL-17, PL-19)", () => {
  it("blocks contested links, racing top-ups (any case), Stripe flows, and replayed top-ups", async () => {
    const race = async <T>(holderId: string, shop: { id: string; domain: string }, fn: () => Promise<T>) => {
      let release!: () => void, linked!: () => void;
      const gate = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { linked = r; });
      const done = b.h.service(async (tx) => {
        await setShopifyBilling(tx, { tenantId: holderId, shop, now: b.now(), graceDays: 7 }); linked(); await gate;
      });
      await ready;
      const out = fn(); out.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 150)); release(); await done;
      return out;
    };
    const shop = newShop(), a = await b.tenant(), c = await b.tenant();
    await expect(race(a, shop, () => link(c, shop))).rejects.toMatchObject(conflict("shop_taken"));
    expect(await plan(a)).toMatchObject({ shopify_shop_id: shop.id });
    for (const upper of [false, true]) {
      const tid = await b.tenant(), s = await b.session(tid);
      await expect(race(upper ? tid.toUpperCase() : tid, newShop(),
        () => s.createTopUp({ amount: 2_500 }, `topup-${randomUUID()}`))).rejects.toMatchObject(conflict("billing_provider"));
      expect(await b.h.rows("SELECT 1 FROM wallet_topups WHERE tenant_id=$1", [tid])).toHaveLength(0);
    }

    const { tid, shop: sShop } = await linked(), actorId = await b.owner(tid);
    const sess = (t: string, aid: string, h?: string) => createSession({ db: b.h.database.db, clock: b.h.clock,
      generateId: randomUUID, billing: { stripe: b.stripe.client, plans: stubPlans() },
      ...(h ? { shopifyBilling: { appHandle: h } } : {}) }, { tenantId: t, actorId: aid });
    expect(await sess(tid, actorId, "zs-business-connections").getBillingPlan()).toMatchObject({
      billingProvider: "shopify", checkoutEnabled: false, portalEnabled: false, trialAvailable: false, trialDays: 0,
      shopifyManageUrl: `https://admin.shopify.com/store/${sShop.domain.replace(".myshopify.com", "")}/charges/`
        + "zs-business-connections/pricing_plans",
    });
    expect((await sess(tid, actorId).getBillingPlan()).shopifyManageUrl).toBeNull();
    await expect(sess(tid, actorId).createTopUp({ amount: 2_500 }, `topup-${randomUUID()}`))
      .rejects.toMatchObject(conflict("billing_provider"));
    const st = await b.tenant(), key = `topup-${randomUUID()}`;
    expect(await sess(st, await b.owner(st), "zs-business-connections").getBillingPlan())
      .toMatchObject({ billingProvider: "stripe", shopifyManageUrl: null, trialAvailable: true });
    expect((await (await b.session(st)).createTopUp({ amount: 2_500 }, key)).checkoutUrl).toBeTruthy();
    await b.svc("INSERT INTO tenant_plans (tenant_id,billing_provider,created_at,updated_at) VALUES ($1,'shopify',$2,$2) "
      + "ON CONFLICT (tenant_id) DO UPDATE SET billing_provider='shopify'", [st, b.now()]);
    for (const k of [`topup-${randomUUID()}`, key])
      await expect((await b.session(st)).createTopUp({ amount: 2_500 }, k)).rejects.toMatchObject(conflict("billing_provider"));
  });
});
