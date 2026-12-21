import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { ALL_PLAN_PRICE_KEYS, billingPlanSchema, billingPortalResponseSchema, startPlanCheckoutResponseSchema } from "@zs/contracts";
import { createStripePlansClient, parsePlanEnv, setShopifyBilling } from "@zs/core";
import { parseServerEnv } from "../src/config.js";
import { call, catchMessage, expectErr, NOW, oc, sm, svc, useHarness } from "./setup/t11-helpers.js";
import { fakeStripe, json, STRIPE_CONFIG, stripeApp } from "./stripe-fixtures.js";

const [clock, RETURN_URL] = [{ now: () => new Date(NOW) }, "https://app.haldenrowe.example/settings/plan"];
const PRICES = Object.fromEntries(ALL_PLAN_PRICE_KEYS.map((k) => [k, `price_${k}`]));
const SERVER_BASE = { DATABASE_URL: "postgres://zs_runtime@127.0.0.1:55432/zs_dev", SESSION_CHECK: "local-stub",
  JWT_VERIFIER: "hs256", JWT_SECRET: ["test", "jwt", "s".repeat(32)].join("-") };
const getH = useHarness({ clock });
let stripe: ReturnType<typeof fakeStripe>, portalCalls: string[];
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
  return stripeApp(getH(), { clock, stripe: stripe.client(),
    ...(on ? { stripePlans: createStripePlansClient({ stripe: STRIPE_CONFIG, plans: cfg, fetch }) } : {}),
    ...(shopifyAppHandle ? { shopifyAppHandle } : {}) });
}
const getPlan = (app: ReturnType<typeof plansApp>, path: string, token = getH().a.token) => call(app, "GET", path, { token });

describe("Stripe plans & portal (PL-4..PL-7, PL-13, PL-19, PL-20, PL-26, PL-27)", () => {
  it("shows catalog/features/freeTier, handles checkout/portal/config/404, validates env & Shopify-billed tenants", async () => {
    const [h, app] = [getH(), plansApp()];
    expect([billingPlanSchema.parse((await getPlan(app, "/v1/billing/plan")).body),
      billingPlanSchema.parse((await getPlan(plansApp(false), "/v1/billing/plan")).body)]).toEqual([
      oc({ status: "none", plan: null, limits: null, readOnly: false, checkoutEnabled: true, portalEnabled: false, trialAvailable: true }),
      oc({ checkoutEnabled: false, trialAvailable: false })]);
    for (const p of ["/v1/billing/plan", "/v1/billing/plan?features=0", "/v1/billing/plan?features=true"]) {
      const plain = await getPlan(app, p);
      const bodyObj = plain.body as { catalog: object[] };
      expect([plain.status, "features" in bodyObj, bodyObj.catalog.every((o) => !("features" in o))]).toEqual([200, false, true]);
    }
    const asked = await getPlan(app, "/v1/billing/plan?features=1");
    const view = billingPlanSchema.parse(asked.body);
    expect([view.features?.map((f) => f.kind), view.features!.every((f) => f.state === "off" && f.offReason === "not_running"),
      view.catalog.every((o) => o.features!.every((f) => f.state === "off")), "freeTier" in (asked.body as object),
      billingPlanSchema.parse((await getPlan(app, "/v1/billing/plan?features=1&free=1")).body).freeTier])
      .toEqual([["appointment_reminder", "review_request", "inquiry_followup", "missed_call_textback"], true, true, false, false]);

    const res = await call(app, "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, key: randomUUID(), body: { plan: "studio", interval: "year" } });
    const body = startPlanCheckoutResponseSchema.parse(res.body);
    const last = stripe.calls.at(-1)!;
    expect([res.status, body.checkout, last.headers["Idempotency-Key"], last.form.get("line_items[0][price]"),
      (await call(app, "POST", "/v1/billing/plan/checkout", { token: h.b.token, body: { plan: "studio", interval: "year" } })).status,
      (await call(plansApp(false), "POST", "/v1/billing/plan/checkout",
        { token: h.b.token, key: randomUUID(), body: { plan: "solo", interval: "month" } })).status])
      .toEqual([201, oc({ plan: "studio", interval: "year", status: "pending", trialDays: 14 }),
        `zsp-${body.checkout.id}`, "price_hub_studio_year", 400, 404]);
    expect(expectErr(await call(app, "POST", "/v1/billing/plan/checkout",
      { token: h.b.token, key: randomUUID(), body: { plan: "pro", interval: "month" } }), 409, "Conflict", "checkout_open").details)
      .toEqual({ reason: "checkout_open", checkoutUrl: sm(/^https:\/\/checkout\.stripe\.fake\.test\//) });

    expect((await call(app, "POST", "/v1/billing/portal", { token: h.a.token })).status).toBe(409);
    await svc(h, `INSERT INTO tenant_plans (tenant_id, stripe_customer_id, created_at, updated_at)
      VALUES ($1,'cus_test_portal1',now(),now())
      ON CONFLICT (tenant_id) DO UPDATE SET stripe_customer_id=EXCLUDED.stripe_customer_id`, [h.a.tenantId]);
    const opened = await call(app, "POST", "/v1/billing/portal", { token: h.a.token });
    const p0 = new URLSearchParams(portalCalls[0]);
    const cfg = await call(plansApp(true, undefined, "bpc_test_config1"), "POST", "/v1/billing/portal", { token: h.a.token });
    const parsedCfg = parsePlanEnv({
      STRIPE_PLAN_PRICES: JSON.stringify(PRICES), STRIPE_PLAN_RETURN_URL: RETURN_URL, STRIPE_PORTAL_CONFIGURATION: "bpc_test_config1",
    });
    expect([opened.status, billingPortalResponseSchema.parse(opened.body).url, p0.get("customer"), p0.get("return_url"),
      p0.has("configuration"), (await call(plansApp(false), "POST", "/v1/billing/portal", { token: h.a.token })).status,
      portalCalls.length, cfg.status, new URLSearchParams(portalCalls[1]).get("configuration"), parsedCfg])
      .toEqual([200, sm(/^https:\/\/billing\.stripe\.fake\.test\//), "cus_test_portal1", RETURN_URL, false, 404, 2, 200,
        "bpc_test_config1", oc({ portalConfiguration: "bpc_test_config1" })]);

    const msg = catchMessage(() => parsePlanEnv({
      STRIPE_PLAN_PRICES: JSON.stringify({ hub_solo_month: "price_secretish1" }), STRIPE_PLAN_RETURN_URL: RETURN_URL }));
    const base = { STRIPE_PLAN_PRICES: JSON.stringify(PRICES), STRIPE_PLAN_RETURN_URL: RETURN_URL };
    const mk = (trialDays?: number) => createStripePlansClient({ stripe: STRIPE_CONFIG,
      plans: { prices: PRICES, returnUrl: RETURN_URL, ...(trialDays === undefined ? {} : { trialDays }) } });
    expect([parsePlanEnv({}), /STRIPE_PLAN_PRICES/.test(msg), msg.includes("price_secretish1"), parsePlanEnv(base)?.trialDays,
      parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: "0" })?.trialDays, parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: "30" })?.trialDays,
      mk().config.trialDays, parseServerEnv(SERVER_BASE).shopifyAppHandle,
      parseServerEnv({ ...SERVER_BASE, SHOPIFY_BILLING_APP_HANDLE: "zs-business-connections" }).shopifyAppHandle])
      .toEqual([null, true, false, undefined, 0, 30, 14, null, "zs-business-connections"]);
    expect(() => parsePlanEnv({ STRIPE_PLAN_PRICES: JSON.stringify(PRICES) })).toThrow(/STRIPE_PLAN_RETURN_URL/);
    for (const bad of ["31", "-1", "1.5", "x"])
      expect(() => parsePlanEnv({ ...base, STRIPE_PLAN_TRIAL_DAYS: bad }), bad).toThrow(/STRIPE_PLAN_TRIAL_DAYS/);
    expect(() => mk(31)).toThrow(/trialDays/);
    expect(() => parseServerEnv({ ...SERVER_BASE, ...base })).toThrow(/STRIPE_PLAN_PRICES needs the STRIPE_ top-up variables/);
    for (const bad of ["", "Has Space", "https://apps.shopify.com/x", "-lead"])
      expect(() => parseServerEnv({ ...SERVER_BASE, SHOPIFY_BILLING_APP_HANDLE: bad })).toThrow(/SHOPIFY_BILLING_APP_HANDLE/);

    const shop = { id: "gid://shopify/Shop/90210", domain: "halden-rowe.myshopify.com" };
    const link = (v: typeof shop | null) =>
      h.fixture.service((tx) => setShopifyBilling(tx, { tenantId: h.b.tenantId, shop: v, now: clock.now(), graceDays: 7 }));
    await svc(h, "UPDATE plan_checkouts SET status='expired' WHERE tenant_id=$1 AND status='pending'", [h.b.tenantId]);
    await link(shop);
    try {
      expect([billingPlanSchema.parse((await getPlan(plansApp(true, "zs-business-connections"), "/v1/billing/plan", h.b.token)).body),
        billingPlanSchema.parse((await getPlan(plansApp(), "/v1/billing/plan", h.b.token)).body).shopifyManageUrl])
        .toEqual([oc({ billingProvider: "shopify", checkoutEnabled: false, portalEnabled: false, trialAvailable: false,
          shopifyManageUrl: "https://admin.shopify.com/store/halden-rowe/charges/zs-business-connections/pricing_plans" }), null]);
      expectErr(await call(plansApp(), "POST", "/v1/billing/plan/checkout",
        { token: h.b.token, key: randomUUID(), body: { plan: "solo", interval: "month" } }), 409, "Conflict", "billing_provider");
    } finally { await link(null); }
  });
});
