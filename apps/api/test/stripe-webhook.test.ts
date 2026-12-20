import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { createTopUpResponseSchema, topUpSchema, walletSummarySchema } from "@zs/contracts";
import { signStripeWebhook } from "@zs/core";
import { createRuntimePool, createScopedDatabase } from "@zs/db";
import { createBillingRunner, createBillingWorkerFromPool } from "../src/billing/runner.js";
import { call, clock, expectErr, NOW, oc, readRes, rows, UNAUTH_WEBHOOK, useHarness, withHarness } from "./setup/t11-helpers.js";
import { fakeStripe, PREVIOUS_STRIPE_WEBHOOK_SECRET, STRIPE_WEBHOOK_SECRET, stripeApp } from "./stripe-fixtures.js";

const [NOW_S, WEBHOOK] = [Math.floor(clock.now().getTime() / 1000),
  { secrets: { current: STRIPE_WEBHOOK_SECRET, previous: PREVIOUS_STRIPE_WEBHOOK_SECRET }, livemode: false }];
const [eventId, stripeId] = [() => `evt_test_${randomUUID().replaceAll("-", "")}`,
  (p: string) => `${p}_test_${randomUUID().replaceAll("-", "").slice(0, 24)}`];
const makeEvent = (type: string, object: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ id: eventId(), object: "event", type, livemode: false, created: NOW_S, data: { object }, ...over });
interface PostOpts { timestamp?: number; secret?: string; signedBody?: string; header?: string | null }
async function post(target: ReturnType<typeof stripeApp>, body: string, opts: PostOpts = {}) {
  const header = opts.header === undefined
    ? signStripeWebhook(opts.secret ?? STRIPE_WEBHOOK_SECRET, opts.timestamp ?? NOW_S, opts.signedBody ?? body) : opts.header;
  return readRes(await target.request("/webhooks/stripe", {
    method: "POST", headers: { "Content-Type": "application/json", ...(header === null ? {} : { "Stripe-Signature": header }) }, body }));
}

let app: ReturnType<typeof stripeApp>;
const getH = useHarness(undefined, async (h) => { app = stripeApp(h, { clock, stripeWebhook: WEBHOOK }); });
const stored = () => rows<{ id: string; type: string; payload: unknown; attempts: number; processed_at: Date | null }>(
  getH(), "SELECT id, type, payload, attempts, processed_at FROM stripe_events ORDER BY received_at, id");

describe("POST /webhooks/stripe (S-1..S-5)", () => {
  it("stores valid event once, replays, rotates, checks multi-v1/livemode, 401s bad sigs, 400/413/404/503", async () => {
    const h = getH();
    const [sent, rotated, multi] = [makeEvent("checkout.session.expired", { id: stripeId("cs"), object: "checkout.session", metadata: {} }),
      makeEvent("checkout.session.expired", { id: stripeId("cs") }), makeEvent("checkout.session.expired", { id: stripeId("cs") })];
    expect(await post(app, JSON.stringify(sent))).toMatchObject({ status: 200, body: { received: true, stored: true } });
    expect((await stored()).find((r) => r.id === sent.id))
      .toEqual({ id: sent.id, type: "checkout.session.expired", payload: sent, attempts: 0, processed_at: null });
    const [b0, multiBody] = [await stored(), JSON.stringify(multi)];
    const good = signStripeWebhook(STRIPE_WEBHOOK_SECRET, NOW_S, multiBody).split(",")[1]!;
    expect([(await post(app, JSON.stringify(sent), { timestamp: NOW_S + 60 })).body,
      (await post(app, JSON.stringify(sent))).body, await stored(),
      (await post(app, JSON.stringify(rotated), { secret: PREVIOUS_STRIPE_WEBHOOK_SECRET })).body,
      (await post(app, multiBody, { header: `t=${NOW_S},v1=${"0".repeat(64)},${good},v0=ignored` })).body])
      .toEqual([{ received: true, stored: false }, { received: true, stored: false }, b0,
        { received: true, stored: true }, { received: true, stored: true }]);
    const snap = await stored();
    const liveEv = makeEvent("checkout.session.completed", { id: stripeId("cs") }, { livemode: true });
    expect([snap.map((r) => r.id), await post(app, JSON.stringify(liveEv)), await stored()]).toEqual([
      expect.arrayContaining([rotated.id, multi.id]), oc({ status: 200, body: { received: true, stored: false } }), snap]);

    const other = "whsec_" + Buffer.from(["other", "stripe", "z".repeat(24)].join("-")).toString("base64");
    const sigBody = JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }));
    const s = signStripeWebhook(STRIPE_WEBHOOK_SECRET, NOW_S, sigBody);
    for (const [name, opts] of [
      ["missing header", { header: null }], ["empty header", { header: "" }], ["wrong secret", { secret: other }],
      ["tampered body", { signedBody: sigBody.replace("checkout.session.completed", "checkout.session.expired") }],
      ["six minutes early", { timestamp: NOW_S - 360 }], ["six minutes late", { timestamp: NOW_S + 360 }],
      ["no v1 entry", { header: `t=${NOW_S}` }], ["v0 only", { header: s.replace("v1=", "v0=") }],
      ["no timestamp", { header: s.replace(/^t=\d+,/, "") }], ["bad timestamp", { header: s.replace(/^t=\d+/, "t=soon") }],
      ["upper-case hex", { header: s.replace(/v1=(.*)$/, (_m, hex: string) => `v1=${hex.toUpperCase()}`) }],
      ["over-long header", { header: `${s},${"x".repeat(5000)}` }],
    ] as [string, PostOpts][]) expect(await post(app, sigBody, opts), name).toMatchObject({ status: 401, body: UNAUTH_WEBHOOK });
    for (const body of ["{not json", JSON.stringify({ hello: "world" }), JSON.stringify([]),
      JSON.stringify({ ...makeEvent("x.y", {}), id: "not_an_event" }), JSON.stringify({ ...makeEvent("x.y", {}), livemode: "false" }),
      JSON.stringify({ ...makeEvent("x.y", {}), data: {} }), JSON.stringify({ ...makeEvent("x.y", {}), type: "" })])
      expectErr(await post(app, body), 400, "ValidationFailed");
    const bigEv = makeEvent("checkout.session.completed", { id: stripeId("cs"), padding: "x".repeat(256 * 1024) });
    expectErr(await post(app, JSON.stringify(bigEv)), 413, "ValidationFailed");
    expectErr(await post(stripeApp(h, { clock }), JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }))),
      404, "NotFound");
    expect([await stored(), (await post(h.app, "{}")).status]).toEqual([snap, 404]);

    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as { port: number }).port;
    await new Promise((r) => closed.close(r));
    const pool = createRuntimePool({
      connectionString: `postgres://zs_runtime@127.0.0.1:${port}/postgres`, max: 1, connectionTimeoutMs: 500, onError: () => undefined,
    });
    try {
      const [down, body] = [stripeApp(h, { clock, stripeWebhook: WEBHOOK, db: createScopedDatabase(pool) }),
        JSON.stringify(makeEvent("checkout.session.completed", { id: stripeId("cs") }))];
      const r = await post(down, body);
      expect([r.status, r.headers.get("retry-after"), r.body, (await post(down, body, { header: null })).status,
        (await post(app, body)).body]).toEqual([503, "1",
        { error: { code: "Unavailable", message: "Service unavailable", details: {} } }, 401, { received: true, stored: true }]);
    } finally { await pool.end(); }
  });

  it("credits paid top-up once end to end, ignoring replays/duplicates/foreign top-up", async () => {
    await withHarness(undefined, async (e2e) => {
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
      expect([(await post(api, JSON.stringify(completed))).body, (await bal(e2e.a.token)).balance])
        .toEqual([{ received: true, stored: true }, 0]);
      const runner = createBillingRunner({
        worker: createBillingWorkerFromPool({ pool: e2e.database.servicePool, clock, generateId: randomUUID }),
        clock, budgetMs: 20_000, claimLimit: 50,
      });
      expect([await runner.run(), await bal(e2e.a.token),
        ((await call(api, "GET", "/v1/wallet/top-ups", { token: e2e.a.token })).body.items as unknown[]).map((i) => topUpSchema.parse(i))])
        .toEqual([{ passes: 1, claimed: 1, outcomes: { credited: 1 }, budgetSpent: false },
          { currency: "usd", balance: 2_000, reserved: 0, available: 2_000 }, [{ ...created.topup, status: "paid", paidAt: NOW }]]);
      const dup = makeEvent("checkout.session.async_payment_succeeded", completed.data.object);
      expect([(await post(api, JSON.stringify(completed))).body, (await post(api, JSON.stringify(dup))).body,
        await runner.run(), await runner.run(), (await bal(e2e.a.token)).balance, (await bal(e2e.b.token)).balance,
        (await call(api, "GET", "/v1/wallet/top-ups", { token: e2e.b.token })).body]).toEqual([
        { received: true, stored: false }, { received: true, stored: true },
        { passes: 1, claimed: 1, outcomes: { already_credited: 1 }, budgetSpent: false },
        { passes: 1, claimed: 0, outcomes: {}, budgetSpent: false }, 2_000, 0, { items: [] }]);
      const topUpB = createTopUpResponseSchema.parse((await call(api, "POST", "/v1/wallet/top-ups",
        { token: e2e.b.token, key: randomUUID(), body: { amount: 1_000 } })).body);
      const forged = makeEvent("checkout.session.completed", {
        id: stripeId("cs"), mode: "payment", payment_status: "paid", amount_total: 1_000, currency: "usd",
        payment_intent: stripeId("pi"), metadata: { zs_tenant: e2e.a.tenantId, zs_topup: topUpB.topup.id },
      });
      expect([(await post(api, JSON.stringify(forged))).body, await runner.run(),
        (await bal(e2e.a.token)).balance, (await bal(e2e.b.token)).balance])
        .toEqual([{ received: true, stored: true }, { passes: 1, claimed: 1, outcomes: { not_ours: 1 }, budgetSpent: false }, 2_000, 0]);
    });
  }, 30_000);
});
