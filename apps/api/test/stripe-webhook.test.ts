// POST /webhooks/stripe (docs/requirements/stripe.md S-1..S-5) end to end.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTopUpResponseSchema, topUpSchema, walletSummarySchema } from "@zs/contracts";
import { signStripeWebhook } from "@zs/core";
import { createRuntimePool, createScopedDatabase } from "@zs/db";
import { createBillingRunner, createBillingWorkerFromPool } from "../src/billing/runner.js";
import { call, clock, createApiHarness, NOW, type ApiHarness } from "./helpers.js";
import { expectErr, readRes, rows } from "./setup/t11-helpers.js";
import { fakeStripe, PREVIOUS_STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_SECRET, stripeApp } from "./stripe-fixtures.js";

const NOW_S = Math.floor(clock.now().getTime() / 1000);
const UNAUTH = { error: { code: "Unauthorized", message: "Invalid webhook signature", details: {} } };
const WEBHOOK = { secrets: { current: STRIPE_WEBHOOK_SECRET, previous: PREVIOUS_STRIPE_WEBHOOK_SECRET }, livemode: false };
const eventId = () => `evt_test_${randomUUID().replaceAll("-", "")}`;
const stripeId = (p: string) => `${p}_test_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
const makeEvent = (type: string, object: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ id: eventId(), object: "event", type, livemode: false, created: NOW_S, data: { object }, ...over });
interface PostOpts { timestamp?: number; secret?: string; signedBody?: string; header?: string | null }
async function post(target: ReturnType<typeof stripeApp>, body: string, opts: PostOpts = {}) {
  const header = opts.header === undefined
    ? signStripeWebhook(opts.secret ?? STRIPE_WEBHOOK_SECRET, opts.timestamp ?? NOW_S, opts.signedBody ?? body) : opts.header;
  return readRes(await target.request("/webhooks/stripe", {
    method: "POST", headers: { "Content-Type": "application/json", ...(header === null ? {} : { "Stripe-Signature": header }) }, body,
  }));
}

let h: ApiHarness, app: ReturnType<typeof stripeApp>;
beforeAll(async () => { h = await createApiHarness(); app = stripeApp(h, { clock, stripeWebhook: WEBHOOK }); });
afterAll(async () => h?.close());
const stored = () => rows<{ id: string; type: string; payload: unknown; attempts: number; processed_at: Date | null }>(
  h, "SELECT id, type, payload, attempts, processed_at FROM stripe_events ORDER BY received_at, id");

describe("POST /webhooks/stripe (S-3)", () => {
  it("stores valid event once, replays redeliveries, accepts rotation & multi-v1, ignores other livemode", async () => {
    const sent = makeEvent("checkout.session.expired", { id: stripeId("cs"), object: "checkout.session", metadata: {} });
    expect(await post(app, JSON.stringify(sent))).toMatchObject({ status: 200, body: { received: true, stored: true } });
    expect((await stored()).find((r) => r.id === sent.id))
      .toEqual({ id: sent.id, type: "checkout.session.expired", payload: sent, attempts: 0, processed_at: null });
    const before = await stored();
    expect((await post(app, JSON.stringify(sent), { timestamp: NOW_S + 60 })).body).toEqual({ received: true, stored: false });
    expect((await post(app, JSON.stringify(sent))).body).toEqual({ received: true, stored: false });
    expect(await stored()).toEqual(before);

    const [rotated, multi] = [makeEvent("checkout.session.expired", { id: stripeId("cs") }),
      makeEvent("checkout.session.expired", { id: stripeId("cs") })];
    expect((await post(app, JSON.stringify(rotated), { secret: PREVIOUS_STRIPE_WEBHOOK_SECRET })).body)
      .toEqual({ received: true, stored: true });
    const multiBody = JSON.stringify(multi);
    const good = signStripeWebhook(STRIPE_WEBHOOK_SECRET, NOW_S, multiBody).split(",")[1]!;
    expect((await post(app, multiBody, { header: `t=${NOW_S},v1=${"0".repeat(64)},${good},v0=ignored` })).body)
      .toEqual({ received: true, stored: true });
    expect((await stored()).map((r) => r.id)).toEqual(expect.arrayContaining([rotated.id, multi.id]));

    const snap = await stored();
    expect(await post(app, JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }, { livemode: true }))))
      .toMatchObject({ status: 200, body: { received: true, stored: false } });
    expect(await stored()).toEqual(snap);
  });

  const other = "whsec_" + Buffer.from(["other", "stripe", "z".repeat(24)].join("-")).toString("base64");
  it.each<[string, (sig: string, body: string) => PostOpts]>([
    ["missing header", () => ({ header: null })], ["empty header", () => ({ header: "" })], ["wrong secret", () => ({ secret: other })],
    ["tampered body", (_s, b) => ({ signedBody: b.replace("checkout.session.completed", "checkout.session.expired") })],
    ["six minutes early", () => ({ timestamp: NOW_S - 360 })], ["six minutes late", () => ({ timestamp: NOW_S + 360 })],
    ["no v1 entry", () => ({ header: `t=${NOW_S}` })], ["v0 only", (s) => ({ header: s.replace("v1=", "v0=") })],
    ["no timestamp", (s) => ({ header: s.replace(/^t=\d+,/, "") })], ["bad timestamp", (s) => ({ header: s.replace(/^t=\d+/, "t=soon") })],
    ["upper-case hex", (s) => ({ header: s.replace(/v1=(.*)$/, (_m, hex: string) => `v1=${hex.toUpperCase()}`) })],
    ["over-long header", (s) => ({ header: `${s},${"x".repeat(5000)}` })],
  ])("answers 401 for %s and stores nothing", async (_name, makeOpts) => {
    const body = JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }));
    const before = await stored();
    const res = await post(app, body, makeOpts(signStripeWebhook(STRIPE_WEBHOOK_SECRET, NOW_S, body), body));
    expect([res.status, res.body, await stored()]).toEqual([401, UNAUTH, before]);
  });

  it("checks bad bodies (400), >256 KiB (413), unconfigured (404), and DB down (503, 401 first)", async () => {
    const before = await stored();
    for (const body of ["{not json", JSON.stringify({ hello: "world" }), JSON.stringify([]),
      JSON.stringify({ ...makeEvent("x.y", {}), id: "not_an_event" }),
      JSON.stringify({ ...makeEvent("x.y", {}), livemode: "false" }),
      JSON.stringify({ ...makeEvent("x.y", {}), data: {} }),
      JSON.stringify({ ...makeEvent("x.y", {}), type: "" })]) expectErr(await post(app, body), 400, "ValidationFailed");
    expectErr(await post(app, JSON.stringify(makeEvent("checkout.session.completed",
      { id: stripeId("cs"), padding: "x".repeat(256 * 1024) }))), 413, "ValidationFailed");
    expect(await stored()).toEqual(before);
    expectErr(await post(stripeApp(h, { clock }),
      JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }))), 404, "NotFound");
    expect((await post(h.app, "{}")).status).toBe(404);

    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise((r) => closed.close(r));
    const pool = createRuntimePool({
      connectionString: `postgres://zs_runtime@127.0.0.1:${port}/postgres`, max: 1, connectionTimeoutMs: 500, onError: () => undefined,
    });
    try {
      const down = stripeApp(h, { clock, stripeWebhook: WEBHOOK, db: createScopedDatabase(pool) });
      const body = JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }));
      const r = await post(down, body);
      expect([r.status, r.headers.get("retry-after"), r.body])
        .toEqual([503, "1", { error: { code: "Unavailable", message: "Service unavailable", details: {} } }]);
      expect((await post(down, body, { header: null })).status).toBe(401);
      expect((await post(app, body)).body).toEqual({ received: true, stored: true });
    } finally { await pool.end(); }
  });
});

describe("a paid top-up end to end (S-1..S-5)", () => {
  it("credits once after checkout.session.completed, ignores replays/duplicates/foreign top-up", async () => {
    const e2e = await createApiHarness();
    try {
      const stripe = fakeStripe();
      const api = stripeApp(e2e, { clock, stripe: stripe.client(), stripeWebhook: WEBHOOK });
      const created = createTopUpResponseSchema.parse((await call(api, "POST", "/v1/wallet/top-ups",
        { token: e2e.a.token, key: randomUUID(), body: { amount: 2_000 } })).body);
      const form = stripe.calls[0]!.form;
      const completed = makeEvent("checkout.session.completed", {
        id: [...stripe.sessions.values()][0]!.id, object: "checkout.session", mode: "payment", payment_status: "paid",
        status: "complete", amount_total: 2_000, currency: "usd", payment_intent: stripeId("pi"),
        client_reference_id: form.get("client_reference_id"),
        metadata: { zs_tenant: form.get("metadata[zs_tenant]"), zs_topup: form.get("metadata[zs_topup]") },
      });
      const bal = async (tok: string) => walletSummarySchema.parse((await call(api, "GET", "/v1/wallet", { token: tok })).body);
      expect((await post(api, JSON.stringify(completed))).body).toEqual({ received: true, stored: true });
      expect((await bal(e2e.a.token)).balance).toBe(0);

      const runner = createBillingRunner({
        worker: createBillingWorkerFromPool({ pool: e2e.database.servicePool, clock, generateId: randomUUID }),
        clock, budgetMs: 20_000, claimLimit: 50,
      });
      expect(await runner.run()).toEqual({ passes: 1, claimed: 1, outcomes: { credited: 1 }, budgetSpent: false });
      expect(await bal(e2e.a.token)).toEqual({ currency: "usd", balance: 2_000, reserved: 0, available: 2_000 });
      expect(((await call(api, "GET", "/v1/wallet/top-ups", { token: e2e.a.token })).body.items as unknown[])
        .map((i) => topUpSchema.parse(i))).toEqual([{ ...created.topup, status: "paid", paidAt: NOW }]);

      expect((await post(api, JSON.stringify(completed))).body).toEqual({ received: true, stored: false });
      const dup = makeEvent("checkout.session.async_payment_succeeded", completed.data.object);
      expect((await post(api, JSON.stringify(dup))).body).toEqual({ received: true, stored: true });
      expect(await runner.run()).toEqual({ passes: 1, claimed: 1, outcomes: { already_credited: 1 }, budgetSpent: false });
      expect(await runner.run()).toEqual({ passes: 1, claimed: 0, outcomes: {}, budgetSpent: false });
      expect([(await bal(e2e.a.token)).balance, (await bal(e2e.b.token)).balance,
        (await call(api, "GET", "/v1/wallet/top-ups", { token: e2e.b.token })).body]).toEqual([2_000, 0, { items: [] }]);

      const topUpB = createTopUpResponseSchema.parse((await call(api, "POST", "/v1/wallet/top-ups",
        { token: e2e.b.token, key: randomUUID(), body: { amount: 1_000 } })).body);
      const forged = makeEvent("checkout.session.completed", {
        id: stripeId("cs"), mode: "payment", payment_status: "paid", amount_total: 1_000, currency: "usd",
        payment_intent: stripeId("pi"), metadata: { zs_tenant: e2e.a.tenantId, zs_topup: topUpB.topup.id },
      });
      expect((await post(api, JSON.stringify(forged))).body).toEqual({ received: true, stored: true });
      expect(await runner.run()).toEqual({ passes: 1, claimed: 1, outcomes: { not_ours: 1 }, budgetSpent: false });
      expect([(await bal(e2e.a.token)).balance, (await bal(e2e.b.token)).balance]).toEqual([2_000, 0]);
    } finally { await e2e.close(); }
  });
});
