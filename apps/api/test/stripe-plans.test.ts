// Hub plans through the real app (plans.md PL-4..PL-7, PL-13, PL-19, PL-20, PL-26, PL-27).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ALL_PLAN_PRICE_KEYS, billingPlanSchema, billingPortalResponseSchema, startPlanCheckoutResponseSchema,
} from "@zs/contracts";
import { createStripePlansClient, parsePlanEnv, setShopifyBilling } from "@zs/core";
import { parseServerEnv } from "../src/config.js";
import { call, createApiHarness, NOW, type ApiHarness } from "./helpers.js";
import { expectErr, svc } from "./setup/t11-helpers.js";
import { fakeStripe, json, STRIPE_CONFIG, stripeApp } from "./stripe-fixtures.js";

const clock = { now: () => new Date(NOW) };
const RETURN_URL = "https://app.haldenrowe.example/settings/plan";
const PRICES = Object.fromEntries(ALL_PLAN_PRICE_KEYS.map((k) => [k, `price_${k}`]));
const SERVER_BASE = {
  DATABASE_URL: "postgres://zs_runtime@127.0.0.1:55432/zs_dev", SESSION_CHECK: "local-stub",
  JWT_VERIFIER: "hs256", JWT_SECRET: ["test", "jwt", "s".repeat(32)].join("-"),
};
let h: ApiHarness, stripe: ReturnType<typeof fakeStripe>, portalCalls: string[];
beforeAll(async () => { h = await createApiHarness({ clock }); });
afterAll(async () => h?.close());
beforeEach(() => { stripe = fakeStripe(); portalCalls = []; });

function plansApp(on = true, shopifyAppHandle?: string, portalConfiguration?: string) {
  const fetch = async (url: string, init: RequestInit) => {
    if (url.endsWith("/v1/billing_portal/sessions")) {
      portalCalls.push(String(init.body));
      return json(200, { id: "bps_test_1", url: "https://billing.stripe.fake.test/p/session/1" });
    }
    const [id, body] = [`cs_test_${randomUUID().replaceAll("-", "")}`, String(init.body)];
    stripe.calls.push({ url, headers: { ...(init.headers as Record<string, string>) }, form: new URLSearchParams(body), body });
    return json(200, { id, url: `https://checkout.stripe.fake.test/c/pay/${id}` });
  };
  const cfg = { prices: PRICES, returnUrl: RETURN_URL, ...(portalConfiguration ? { portalConfiguration } : {}) };
  return stripeApp(h, {
    clock, stripe: stripe.client(),
    ...(on ? { stripePlans: createStripePlansClient({ stripe: STRIPE_CONFIG, plans: cfg, fetch }) } : {}),
    ...(shopifyAppHandle ? { shopifyAppHandle } : {}),
  });
}
const getPlan = async (app: ReturnType<typeof plansApp>, path: string, token = h.a.token) =>
  call(app, "GET", path, { token });

describe("Stripe plans & portal (PL-4..PL-7, PL-13, PL-19, PL-20, PL-26, PL-27)", () => {
  it("shows catalog and gates features/freeTier behind query opt-ins", async () => {
    const app = plansApp();
    expect(billingPlanSchema.parse((await getPlan(app, "/v1/billing/plan")).body)).toMatchObject({
      status: "none", plan: null, limits: null, readOnly: false, checkoutEnabled: true, portalEnabled: false, trialAvailable: true,
    });
    expect(billingPlanSchema.parse((await getPlan(plansApp(false), "/v1/billing/plan")).body))
      .toMatchObject({ checkoutEnabled: false, trialAvailable: false });
    for (const p of ["/v1/billing/plan", "/v1/billing/plan?features=0", "/v1/billing/plan?features=true"]) {
      const plain = await getPlan(app, p);
      expect([plain.status, "features" in (plain.body as object)]).toEqual([200, false]);
      expect((plain.body as { catalog: object[] }).catalog.every((o) => !("features" in o))).toBe(true);
    }
    const asked = await getPlan(app, "/v1/billing/plan?features=1");
    const view = billingPlanSchema.parse(asked.body);
    expect(view.features?.map((f) => f.kind))
      .toEqual(["appointment_reminder", "review_request", "inquiry_followup", "missed_call_textback"]);
    expect(view.features!.every((f) => f.state === "off" && f.offReason === "not_running")).toBe(true);
    expect(view.catalog.every((o) => o.features!.every((f) => f.state === "off"))).toBe(true);
    expect("freeTier" in (asked.body as object)).toBe(false);
    expect(billingPlanSchema.parse((await getPlan(app, "/v1/billing/plan?features=1&free=1")).body).freeTier).toBe(false);
  });

  it("handles checkout, portal, configuration ID, and off/404", async () => {
    const app = plansApp();
    const res = await call(app, "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, key: randomUUID(), body: { plan: "studio", interval: "year" } });
    expect(res.status).toBe(201);
    const body = startPlanCheckoutResponseSchema.parse(res.body);
    expect(body.checkout).toMatchObject({ plan: "studio", interval: "year", status: "pending", trialDays: 14 });
    expect([stripe.calls.at(-1)!.headers["Idempotency-Key"], stripe.calls.at(-1)!.form.get("line_items[0][price]")])
      .toEqual([`zsp-${body.checkout.id}`, "price_hub_studio_year"]);
    expect((await call(app, "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, body: { plan: "studio", interval: "year" } })).status).toBe(400);
    const open = await call(app, "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, key: randomUUID(), body: { plan: "pro", interval: "month" } });
    expect(expectErr(open, 409, "Conflict", "checkout_open").details)
      .toEqual({ reason: "checkout_open", checkoutUrl: expect.stringMatching(/^https:\/\/checkout\.stripe\.fake\.test\//) });
    expect((await call(plansApp(false), "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, key: randomUUID(), body: { plan: "solo", interval: "month" } })).status).toBe(404);

    expect((await call(app, "POST", "/v1/billing/portal", { token: h.a.token })).status).toBe(409);
    await svc(h, `INSERT INTO tenant_plans (tenant_id, stripe_customer_id, created_at, updated_at)
      VALUES ($1,'cus_test_portal1',now(),now())
      ON CONFLICT (tenant_id) DO UPDATE SET stripe_customer_id=EXCLUDED.stripe_customer_id`, [h.a.tenantId]);
    const opened = await call(app, "POST", "/v1/billing/portal", { token: h.a.token });
    expect(opened.status).toBe(200);
    expect(billingPortalResponseSchema.parse(opened.body).url).toMatch(/^https:\/\/billing\.stripe\.fake\.test\//);
    const p0 = new URLSearchParams(portalCalls[0]);
    expect([p0.get("customer"), p0.get("return_url"), p0.has("configuration")]).toEqual(["cus_test_portal1", RETURN_URL, false]);
    expect([(await call(plansApp(false), "POST", "/v1/billing/portal", { token: h.a.token })).status, portalCalls.length])
      .toEqual([404, 1]);
    const cfg = await call(plansApp(true, undefined, "bpc_test_config1"), "POST", "/v1/billing/portal", { token: h.a.token });
    expect([cfg.status, new URLSearchParams(portalCalls[1]).get("configuration")]).toEqual([200, "bpc_test_config1"]);
    expect(parsePlanEnv({ STRIPE_PLAN_PRICES: JSON.stringify(PRICES), STRIPE_PLAN_RETURN_URL: RETURN_URL,
      STRIPE_PORTAL_CONFIGURATION: "bpc_test_config1" })).toMatchObject({ portalConfiguration: "bpc_test_config1" });
  });

  it("validates plan env and handles Shopify-billed tenants", async () => {
    expect(parsePlanEnv({})).toBeNull();
    let msg = "";
    try {
      parsePlanEnv({ STRIPE_PLAN_PRICES: JSON.stringify({ hub_solo_month: "price_secretish1" }), STRIPE_PLAN_RETURN_URL: RETURN_URL });
    }
    catch (err) { msg = (err as Error).message; }
    expect([/STRIPE_PLAN_PRICES/.test(msg), msg.includes("price_secretish1")]).toEqual([true, false]);
    expect(() => parsePlanEnv({ STRIPE_PLAN_PRICES: JSON.stringify(PRICES) })).toThrow(/STRIPE_PLAN_RETURN_URL/);
    const base = { STRIPE_PLAN_PRICES: JSON.stringify(PRICES), STRIPE_PLAN_RETURN_URL: RETURN_URL };
    expect([parsePlanEnv(base)?.trialDays, parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: "0" })?.trialDays,
      parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: "30" })?.trialDays]).toEqual([undefined, 0, 30]);
    const mk = (trialDays?: number) => createStripePlansClient({
      stripe: STRIPE_CONFIG, plans: { prices: PRICES, returnUrl: RETURN_URL, ...(trialDays === undefined ? {} : { trialDays }) },
    });
    expect(mk().config.trialDays).toBe(14);
    for (const bad of ["31", "-1", "1.5", "x"])
      expect(() => parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: bad }), bad).toThrow(/STRIPE_PLAN_TRIAL_DAYS/);
    expect(() => mk(31)).toThrow(/trialDays/);
    expect(() => parseServerEnv({ ...SERVER_BASE, ...base })).toThrow(/STRIPE_PLAN_PRICES needs the STRIPE_ top-up variables/);
    expect(parseServerEnv(SERVER_BASE).shopifyAppHandle).toBeNull();
    expect(parseServerEnv({ ...SERVER_BASE, SHOPIFY_BILLING_APP_HANDLE: "zs-business-connections" }).shopifyAppHandle)
      .toBe("zs-business-connections");
    for (const bad of ["", "Has Space", "https://apps.shopify.com/x", "-lead"])
      expect(() => parseServerEnv({ ...SERVER_BASE, SHOPIFY_BILLING_APP_HANDLE: bad })).toThrow(/SHOPIFY_BILLING_APP_HANDLE/);

    const shop = { id: "gid://shopify/Shop/90210", domain: "halden-rowe.myshopify.com" };
    const link = (v: typeof shop | null) =>
      h.fixture.service((tx) => setShopifyBilling(tx, { tenantId: h.b.tenantId, shop: v, now: clock.now(), graceDays: 7 }));
    await svc(h, "UPDATE plan_checkouts SET status='expired' WHERE tenant_id=$1 AND status='pending'", [h.b.tenantId]);
    await link(shop);
    try {
      expect(billingPlanSchema.parse((await getPlan(plansApp(true, "zs-business-connections"), "/v1/billing/plan", h.b.token)).body))
        .toMatchObject({
          billingProvider: "shopify", checkoutEnabled: false, portalEnabled: false, trialAvailable: false,
          shopifyManageUrl: "https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans",
        });
      expect(billingPlanSchema.parse((await getPlan(plansApp(), "/v1/billing/plan", h.b.token)).body).shopifyManageUrl).toBeNull();
      expectErr(await call(plansApp(), "POST", "/v1/billing/plan/checkout",
        { token: h.b.token, key: randomUUID(), body: { plan: "solo", interval: "month" } }), 409, "Conflict", "billing_provider");
    } finally { await link(null); }
  });
});
