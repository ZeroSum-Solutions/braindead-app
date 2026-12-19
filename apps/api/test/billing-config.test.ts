// M5 configuration (stripe.md S-8, S-9; plans.md PL-13, PL-20).
import { describe, expect, it } from "vitest";
import { assertBillingCronFits, parseBillingEnv } from "../src/billing/config.js";
import { parseServerEnv } from "../src/config.js";
import { PLACEHOLDER_CRON_SECRET } from "../src/delivery/config.js";
import {
  BASE_ENV, CA_CERT, checkBadEnv, checkMissing, checkWorkerCron, CRON_SECRET, DB_PW, LOCAL_SVC, omit, REMOTE_SVC,
} from "./api-test-kit.js";
import { SECRET } from "./helpers.js";
import { PREVIOUS_STRIPE_WEBHOOK_SECRET, STRIPE_KEY, STRIPE_LIVE_KEY, STRIPE_WEBHOOK_SECRET } from "./stripe-fixtures.js";
const STRIPE: Record<string, string> = {
  STRIPE_SECRET_KEY: STRIPE_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_LIVEMODE: "false",
  STRIPE_SUCCESS_URL: "https://app.haldenrowe.example/billing/success",
  STRIPE_CANCEL_URL: "https://app.haldenrowe.example/billing/cancel",
};
const ON = { BILLING_WORKER: "on", BILLING_DATABASE_URL: LOCAL_SVC };

describe("billing & Stripe config (S-8, S-9, PL-13, PL-20)", () => {
  it("parses API STRIPE_* env and refuses partial/invalid sets without leaking secrets", () => {
    expect([parseServerEnv(BASE_ENV).stripe, parseServerEnv({ ...BASE_ENV, STRIPE_SECRET_KEY: "", STRIPE_LIVEMODE: "" }).stripe])
      .toEqual([null, null]);
    expect(parseServerEnv({ ...BASE_ENV, ...STRIPE }).stripe).toEqual({
      client: { secretKey: STRIPE_KEY, successUrl: STRIPE.STRIPE_SUCCESS_URL, cancelUrl: STRIPE.STRIPE_CANCEL_URL },
      webhook: { livemode: false, secrets: { current: STRIPE_WEBHOOK_SECRET } },});
    expect(parseServerEnv({
      ...BASE_ENV, ...STRIPE, STRIPE_WEBHOOK_PREVIOUS_SECRET: PREVIOUS_STRIPE_WEBHOOK_SECRET,
      STRIPE_CURRENCY: "eur", STRIPE_TOPUP_MIN: "1000", STRIPE_TOPUP_MAX: "20000",
      STRIPE_API_VERSION: "2026-09-30.acacia", STRIPE_BASE_URL: "http://127.0.0.1:12111",
    }).stripe).toEqual({
      client: {
        secretKey: STRIPE_KEY, successUrl: STRIPE.STRIPE_SUCCESS_URL, cancelUrl: STRIPE.STRIPE_CANCEL_URL,
        currency: "eur", minTopUp: 1000, maxTopUp: 20000, apiVersion: "2026-09-30.acacia", baseUrl: "http://127.0.0.1:12111",
      }, webhook: { livemode: false, secrets: { current: STRIPE_WEBHOOK_SECRET, previous: PREVIOUS_STRIPE_WEBHOOK_SECRET } },});
    expect(parseServerEnv({ ...BASE_ENV, ...STRIPE, STRIPE_SECRET_KEY: STRIPE_LIVE_KEY, STRIPE_LIVEMODE: "true" }).stripe)
      .toMatchObject({ webhook: { livemode: true } });
    checkMissing(parseServerEnv, { ...BASE_ENV, ...STRIPE }, Object.keys(STRIPE), [STRIPE_KEY, STRIPE_WEBHOOK_SECRET, SECRET]);
    const shortKey = ["sk", "test", "short"].join("_");
    const badKey = ["sk", "test", "has space", "x".repeat(10)].join("_");
    const badWhsec = "whsec_" + "!".repeat(20);
    checkBadEnv(parseServerEnv, { ...BASE_ENV, ...STRIPE }, [
      [{ ...omit(STRIPE, "STRIPE_SECRET_KEY"), STRIPE_SECRET_KEY: undefined, STRIPE_WEBHOOK_SECRET: undefined,
        STRIPE_LIVEMODE: undefined, STRIPE_SUCCESS_URL: undefined, STRIPE_CANCEL_URL: undefined, STRIPE_TOPUP_MIN: "500" },
        /STRIPE_SECRET_KEY.*STRIPE_WEBHOOK_SECRET/], [{ STRIPE_SECRET_KEY: "pk_test_" + "x".repeat(24) }, /STRIPE_SECRET_KEY/],
      [{ STRIPE_SECRET_KEY: shortKey }, /^Invalid environment/], [{ STRIPE_SECRET_KEY: badKey }, /^Invalid environment/],
      [{ STRIPE_WEBHOOK_SECRET: "not-a-whsec" }, /STRIPE_WEBHOOK_SECRET/], [{ STRIPE_WEBHOOK_SECRET: badWhsec }, /^Invalid environment/],
      [{ STRIPE_WEBHOOK_PREVIOUS_SECRET: badWhsec }, /^Invalid environment/],
      [{ STRIPE_LIVEMODE: "yes" }, /STRIPE_LIVEMODE: must be true or false/],
      [{ STRIPE_SUCCESS_URL: "http://app.haldenrowe.example/ok" }, /successUrl must use https/],
      [{ STRIPE_SUCCESS_URL: "ftp://x" }, /^Invalid environment/],
      [{ STRIPE_CANCEL_URL: "/billing/cancel" }, /STRIPE_CANCEL_URL/], [{ STRIPE_CURRENCY: "USD" }, /STRIPE_CURRENCY/],
      [{ STRIPE_TOPUP_MIN: "0" }, /STRIPE_TOPUP_MIN/], [{ STRIPE_TOPUP_MAX: "1.5" }, /STRIPE_TOPUP_MAX/],
      [{ STRIPE_API_VERSION: "latest" }, /STRIPE_API_VERSION/], [{ STRIPE_BASE_URL: "http://api.stripe.example" }, /STRIPE_BASE_URL/],
      [{ STRIPE_TOPUP_MIN: "6000", STRIPE_TOPUP_MAX: "5000" }, /minTopUp must not exceed maxTopUp/],
      [{ STRIPE_LIVEMODE: "true" }, /STRIPE_LIVEMODE does not match/],
      [{ STRIPE_SECRET_KEY: STRIPE_LIVE_KEY }, /STRIPE_LIVEMODE does not match/],
      [{ STRIPE_LIVEMODE: undefined }, /^Invalid environment/],
    ], [shortKey, badKey, badWhsec, STRIPE_KEY, STRIPE_WEBHOOK_SECRET, SECRET]);
  });

  it("parses billing worker, Shopify (PL-20), plan read key mode (PL-13), TLS, cron cap, and secrets", () => {
    expect([parseBillingEnv({}), parseBillingEnv({ BILLING_WORKER: "off", BILLING_DATABASE_URL: "bad", BILLING_CLAIM_LIMIT: "9999" }),
      parseBillingEnv({ CRON_SECRET }), parseBillingEnv({ DELIVERY_WORKER: "on" }),]).toEqual([
      { runner: null, cronSecret: null }, { runner: null, cronSecret: null },
      { runner: null, cronSecret: CRON_SECRET }, { runner: null, cronSecret: null },]);
    expect(parseBillingEnv({ ...ON, CRON_SECRET })).toEqual({
      cronSecret: CRON_SECRET, runner: {
        serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined, claimLimit: 50, budgetMs: 20_000, intervalMs: 30_000,
        stripeReader: null, planGraceDays: 7, shopify: null,},});
    expect(parseBillingEnv({ ...ON, BILLING_CLAIM_LIMIT: "10", BILLING_RUN_BUDGET_MS: "5000", BILLING_INTERVAL_MS: "60000" }).runner)
      .toMatchObject({ claimLimit: 10, budgetMs: 5_000, intervalMs: 60_000 });
    const shortCron = ["cron", "s".repeat(10)].join("-");
    checkBadEnv(parseBillingEnv, ON, [
      ...["ON", "true", "1", "yes", ""].map((v) => [{ BILLING_WORKER: v }, /BILLING_WORKER must be on or off/] as const),
      [{ BILLING_CLAIM_LIMIT: "0" }, /BILLING_CLAIM_LIMIT/], [{ BILLING_CLAIM_LIMIT: "501" }, /BILLING_CLAIM_LIMIT/],
      [{ BILLING_RUN_BUDGET_MS: "999" }, /BILLING_RUN_BUDGET_MS/], [{ BILLING_RUN_BUDGET_MS: "600001" }, /BILLING_RUN_BUDGET_MS/],
      [{ BILLING_INTERVAL_MS: "abc" }, /BILLING_INTERVAL_MS/], [{ BILLING_DATABASE_URL: undefined }, /BILLING_DATABASE_URL/],
      [{ BILLING_DATABASE_URL: "" }, /BILLING_DATABASE_URL/], [{ BILLING_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT is required/],
      [{ BILLING_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: "MIIB-not-a-pem-" + "x".repeat(10) }, /DATABASE_CA_CERT/],
      [{ BILLING_DATABASE_URL: `${REMOTE_SVC}?sslmode=no-verify`, DATABASE_CA_CERT: CA_CERT }, /query string/],
      [{ BILLING_DATABASE_URL: `${LOCAL_SVC}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT }, /query string/],
      [{ BILLING_DATABASE_URL: `${LOCAL_SVC}?host=db.abcd.supabase.co` }, /DATABASE_CA_CERT is required/],
      [{ BILLING_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT, BILLING_CLAIM_LIMIT: "0" }, /^Invalid environment/],
      [{ CRON_SECRET: shortCron }, /CRON_SECRET must be at least 32/],
      [{ CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /\.env\.example placeholder/],
      [{ BILLING_WORKER: undefined, CRON_SECRET: shortCron }, /^Invalid environment/],
      [{ BILLING_WORKER: undefined, CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /\.env\.example placeholder/],
    ], [DB_PW, "MIIB-not-a-pem-", shortCron, CRON_SECRET]);
    const token = ["shppa", "t".repeat(32)].join("_");
    const handles = { hub_solo: "solo", hub_studio: "studio", hub_pro: "pro", hub_studio_founding: "studio-f", hub_pro_founding: "pro-f" };
    const SHOPIFY = {
      BILLING_SHOPIFY_PARTNER_ID: "5300652", BILLING_SHOPIFY_PARTNER_TOKEN: token, BILLING_SHOPIFY_APP_ID: "444984655873",
      BILLING_SHOPIFY_PLAN_HANDLES: JSON.stringify(handles),};
    expect(parseBillingEnv({ ...ON, ...SHOPIFY }).runner?.shopify).toEqual({
      syncLimit: 20, reader: {
        partnerId: "5300652", token, appId: "444984655873", planHandles: handles, apiVersion: "2026-10",
        baseUrl: "https://partners.shopify.com", timeoutMs: 8_000,
      },});
    expect(parseBillingEnv({
      ...ON, ...SHOPIFY, BILLING_SHOPIFY_SYNC_LIMIT: "5", BILLING_SHOPIFY_API_VERSION: "2027-01",
      BILLING_SHOPIFY_BASE_URL: "http://127.0.0.1:9998",
    }).runner?.shopify).toMatchObject({ syncLimit: 5, reader: { apiVersion: "2027-01", baseUrl: "http://127.0.0.1:9998" } });
    checkBadEnv(parseBillingEnv, ON, [[omit(SHOPIFY, "BILLING_SHOPIFY_APP_ID"), /missing BILLING_SHOPIFY_APP_ID/],
      [{ BILLING_SHOPIFY_API_VERSION: "2026-10" }, /needs BILLING_SHOPIFY_PARTNER_ID/],
      [{ BILLING_SHOPIFY_SYNC_LIMIT: "5" }, /needs BILLING_SHOPIFY_PARTNER_ID/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_PLAN_HANDLES: "{" }, /PLAN_HANDLES is not JSON/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_PLAN_HANDLES: JSON.stringify({ ...handles, hub_pro: "solo" }) }, /distinct/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_PLAN_HANDLES: JSON.stringify({ hub_solo: "solo" }) }, /planHandles/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_PARTNER_TOKEN: `${token} x` }, /token: invalid/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_BASE_URL: "http://partners.example.test" }, /must use https/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_SYNC_LIMIT: "101" }, /BILLING_SHOPIFY_SYNC_LIMIT/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_BASE_URL: "https://user:pw@partners.example.test" }, /credentials/],
      [{ ...SHOPIFY, BILLING_SHOPIFY_BASE_URL: "https://partners.example.test/x?y=1" }, /origin only/],
    ], [token]);
    const [rkTest, rkLive] = [["rk", "test", "k".repeat(24)].join("_"), ["rk", "live", "k".repeat(24)].join("_")];
    expect(parseBillingEnv({ ...ON, BILLING_STRIPE_KEY: rkTest, STRIPE_LIVEMODE: "false", BILLING_PLAN_GRACE_DAYS: "3" }).runner)
      .toMatchObject({ stripeReader: { secretKey: rkTest }, planGraceDays: 3 });
    expect(parseBillingEnv({
      ...ON, BILLING_STRIPE_KEY: rkTest, STRIPE_LIVEMODE: "false", BILLING_STRIPE_BASE_URL: "http://127.0.0.1:9999",
    }).runner).toMatchObject({ stripeReader: { secretKey: rkTest, baseUrl: "http://127.0.0.1:9999" } });
    expect(parseBillingEnv({ ...ON, BILLING_STRIPE_KEY: rkLive, STRIPE_LIVEMODE: "true" }).runner)
      .toMatchObject({ stripeReader: { secretKey: rkLive } });
    expect(parseBillingEnv({ ...ON, STRIPE_LIVEMODE: "true" }).runner).toMatchObject({ stripeReader: null });
    expect(parseBillingEnv({ BILLING_WORKER: "off", BILLING_STRIPE_KEY: rkLive })).toEqual({ runner: null, cronSecret: null });
    checkBadEnv(parseBillingEnv, ON, [[{ BILLING_STRIPE_KEY: "pk_test_notasecretkey123" }, /BILLING_STRIPE_KEY/],
      ...["0", "31", "x"].map((v) => [{ BILLING_PLAN_GRACE_DAYS: v }, /BILLING_PLAN_GRACE_DAYS/] as const),
      [{ BILLING_STRIPE_KEY: rkTest, STRIPE_LIVEMODE: "true" }, /does not match the mode/],
      [{ BILLING_STRIPE_KEY: rkLive, STRIPE_LIVEMODE: "false" }, /does not match the mode/],
      [{ BILLING_STRIPE_KEY: rkTest }, /needs STRIPE_LIVEMODE/],
      [{ BILLING_STRIPE_KEY: rkTest, STRIPE_LIVEMODE: "" }, /needs STRIPE_LIVEMODE/],
      [{ BILLING_STRIPE_KEY: rkLive }, /needs STRIPE_LIVEMODE/],
      [{ BILLING_STRIPE_KEY: rkLive, STRIPE_LIVEMODE: "" }, /needs STRIPE_LIVEMODE/],
      ...["yes", "TRUE", "1", " true"].map((m) => [{ BILLING_STRIPE_KEY: rkLive, STRIPE_LIVEMODE: m }, /must be true or false/] as const),
    ], [rkTest, rkLive, "pk_test_notasecretkey123"]);
    checkWorkerCron(parseBillingEnv, assertBillingCronFits, ON, "BILLING_DATABASE_URL", "BILLING_RUN_BUDGET_MS");
    for (const url of ["postgres://postgres@localhost:55432/postgres", "postgres://postgres@[::1]:55432/postgres"])
      expect(parseBillingEnv({ ...ON, BILLING_DATABASE_URL: url }).runner).toMatchObject({ databaseCaCert: undefined });
  });
});
