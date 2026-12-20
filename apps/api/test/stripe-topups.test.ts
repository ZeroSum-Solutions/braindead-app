import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTopUpResponseSchema, topUpSchema } from "@zs/contracts";
import { CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS } from "@zs/core";
import { call, expectErr, manualClock, NOW, oc, rows, signedInMember, svc, useHarness } from "./setup/t11-helpers.js";
import { CANCEL_URL, fakeStripe, json, STRIPE_KEY, stripeApp, SUCCESS_URL } from "./stripe-fixtures.js";

const mc = manualClock(NOW);
const getH = useHarness({ clock: mc.clock });
let stripe: ReturnType<typeof fakeStripe>, app: ReturnType<typeof stripeApp>;
let onError: ReturnType<typeof vi.fn<(e: unknown) => void>>;
beforeEach(() => {
  mc.set(Date.parse(NOW));
  [stripe, onError] = [fakeStripe(), vi.fn<(e: unknown) => void>()];
  app = stripeApp(getH(), { clock: mc.clock, stripe: stripe.client(), onError });
});

const topUp = (token: string, amount: unknown, key: string | null = randomUUID()) =>
  call(app, "POST", "/v1/wallet/top-ups", { token, body: { amount }, ...(key === null ? {} : { key }) });
const topUps = (tid: string) => rows<{ id: string; amount: string; status: string }>(
  getH(), "SELECT id, amount, status FROM wallet_topups WHERE tenant_id=$1 ORDER BY created_at, id", [tid]);

describe("wallet top-ups (S-1, S-2)", () => {
  it("records pending top-up, sends keyed Checkout request, replays URL, enforces auth/bounds", async () => {
    const h = getH();
    const res = await topUp(h.a.token, 2_500);
    const body = createTopUpResponseSchema.parse(res.body);
    const [req] = stripe.calls;
    expect([res.status, body.topup, body.checkoutUrl, stripe.calls.length, req!.url, req!.headers, Object.fromEntries(req!.form)]).toEqual([
      201, { id: body.topup.id, amount: 2_500, currency: "usd", status: "pending", refunded: 0, createdAt: NOW, paidAt: null },
      [...stripe.sessions.values()][0]!.url, 1, "https://stripe.fake.test/v1/checkout/sessions",
      oc({ Authorization: `Bearer ${STRIPE_KEY}`, "Idempotency-Key": `zst-${body.topup.id}`,
        "Content-Type": "application/x-www-form-urlencoded" }),
      { mode: "payment", "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": "2500", "line_items[0][price_data][product_data][name]": "Message credit",
        success_url: SUCCESS_URL, cancel_url: CANCEL_URL, client_reference_id: body.topup.id,
        "metadata[zs_tenant]": h.a.tenantId, "metadata[zs_topup]": body.topup.id,
        "payment_intent_data[metadata][zs_tenant]": h.a.tenantId, "payment_intent_data[metadata][zs_topup]": body.topup.id,
        expires_at: String(Math.floor((Date.parse(NOW) + CHECKOUT_LIFETIME_MS) / 1000)) }]);
    expect(await topUps(h.a.tenantId)).toContainEqual({ id: body.topup.id, amount: "2500", status: "pending" });

    const [before, key] = [await topUps(h.a.tenantId), randomUUID()];
    expectErr(await topUp(h.a.token, 1_000, null), 400, "ValidationFailed");
    expect([stripe.calls.length, await topUps(h.a.tenantId)]).toEqual([1, before]);
    const first = createTopUpResponseSchema.parse((await topUp(h.a.token, 1_200, key)).body);
    mc.advance(5 * 60_000);
    const retry = await topUp(h.a.token, 1_200, key);
    expect([retry.status, createTopUpResponseSchema.parse(retry.body), stripe.calls.length,
      (await topUps(h.a.tenantId)).filter((r) => r.id === first.topup.id).length,
      createTopUpResponseSchema.parse((await topUp(h.a.token, 1_200)).body).topup.id !== first.topup.id,
      (await topUp(h.a.token, 1_500, key)).status]).toEqual([201, first, 2, 1, true, 409]);

    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expectErr(await topUp(staff.token, 1_000), 403, "Forbidden");
    expectErr(await call(stripeApp(h, { clock: mc.clock }), "POST", "/v1/wallet/top-ups",
      { token: h.a.token, key: randomUUID(), body: { amount: 1_000 } }), 404, "NotFound");
    expect([(await call(app, "GET", "/v1/wallet/top-ups", { token: staff.token })).status,
      (await call(app, "POST", "/v1/wallet/top-ups", { body: { amount: 1_000 }, key: randomUUID() })).status]).toEqual([403, 401]);
    const [preBad, badCalls] = [await topUps(h.a.tenantId), stripe.calls.length];
    for (const amount of [499, 50_001, 0, -100, 12.5, "1000", null, 100_000_001])
      expectErr(await topUp(h.a.token, amount), 400, "ValidationFailed");
    expect([(await call(app, "POST", "/v1/wallet/top-ups",
      { token: h.a.token, key: randomUUID(), body: { amount: 1_000, currency: "eur" } })).status,
      stripe.calls.length, await topUps(h.a.tenantId), (await topUp(h.a.token, 500)).status, (await topUp(h.a.token, 50_000)).status])
      .toEqual([400, badCalls, preBad, 201, 201]);
  });

  it("retries 503s with same key, maps 400->500 without leak, enforces retry window/closed, isolates listing", async () => {
    const h = getH();
    for (const [label, answer] of [
      ["Stripe unreachable", () => { throw new TypeError("fetch failed"); }],
      ["Stripe 429", () => json(429, { error: { type: "rate_limit_error" } })],
      ["Stripe 500", () => json(500, { error: { type: "api_error" } })],
      ["Stripe 409", () => json(409, { error: { type: "idempotency_error" } })],
      ["unreadable success", () => json(200, { id: "not-a-session" })],
    ] as [string, () => Response][]) {
      const [key, startCalls] = [randomUUID(), stripe.calls.length];
      stripe.answerNext(answer);
      const failed = await topUp(h.a.token, 3_000, key);
      expectErr(failed, 503, "Unavailable");
      const pending = (await topUps(h.a.tenantId)).filter((r) => r.amount === "3000" && r.status === "pending");
      const retry = await topUp(h.a.token, 3_000, key);
      expect([failed.headers.get("retry-after"), onError.mock.calls.length, retry.status,
        pending.map((r) => r.id).includes(createTopUpResponseSchema.parse(retry.body).topup.id),
        stripe.calls[startCalls + 1]!.body], label).toEqual(["1", 0, 201, true, stripe.calls[startCalls]!.body]);
    }

    stripe.answerNext(() => json(400, { error: { type: "invalid_request_error", code: "parameter_invalid", message: "secret detail" } }));
    const res = await topUp(h.a.token, 4_000);
    expectErr(res, 500, "Internal");
    expect([/secret detail|parameter_invalid/.test(JSON.stringify(res.body)), onError.mock.calls[0]![0]])
      .toEqual([false, oc({ name: "StripeRequestFailed", code: "stripe_400_parameter_invalid", retry: false })]);

    const [k1, k2, beforeRetry] = [randomUUID(), randomUUID(), stripe.calls.length];
    expect((await topUp(h.a.token, 1_000, k1)).status).toBe(201);
    mc.advance(CHECKOUT_RETRY_LIMIT_MS);
    expect((await topUp(h.a.token, 1_000, k1)).status).toBe(201);
    mc.advance(1);
    expectErr(await topUp(h.a.token, 1_000, k1), 409, "Conflict", "topup_closed");
    mc.set(Date.parse(NOW));
    const first = createTopUpResponseSchema.parse((await topUp(h.a.token, 1_000, k2)).body);
    await svc(h, "UPDATE wallet_topups SET status='expired', updated_at=$3 WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, first.topup.id, new Date(mc.now())]);
    expectErr(await topUp(h.a.token, 1_000, k2), 409, "Conflict", "topup_closed");
    expect(stripe.calls.length - beforeRetry).toBe(2);

    mc.advance(10 * 60_000);
    const mineA = createTopUpResponseSchema.parse((await topUp(h.a.token, 777)).body).topup;
    mc.advance(1_000);
    const mineB1 = createTopUpResponseSchema.parse((await topUp(h.b.token, 888)).body).topup;
    mc.advance(1_000);
    const mineB2 = createTopUpResponseSchema.parse((await topUp(h.b.token, 999)).body).topup;
    const listOf = async (tok: string) =>
      ((await call(app, "GET", "/v1/wallet/top-ups", { token: tok })).body.items as unknown[]).map((i) => topUpSchema.parse(i));
    const [itemsA, itemsB] = [await listOf(h.a.token), await listOf(h.b.token)];
    const idsA = new Set(itemsA.map((i) => i.id));
    expect([itemsA[0]!.id, itemsB.slice(0, 2).map((i) => i.id), itemsB.every((i) => !idsA.has(i.id)),
      (await h.fixture.b.run((tx) => tx.query("SELECT id FROM wallet_topups WHERE id=$1", [mineA.id]))).rows])
      .toEqual([mineA.id, [mineB2.id, mineB1.id], true, []]);
  });
});
