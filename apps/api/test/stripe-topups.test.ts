// M5 wallet top-ups through the real app (docs/requirements/stripe.md S-1, S-2).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTopUpResponseSchema, topUpSchema } from "@zs/contracts";
import { CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS } from "@zs/core";
import { call, createApiHarness, NOW, signedInMember, type ApiHarness } from "./helpers.js";
import { expectErr, rows, svc } from "./setup/t11-helpers.js";
import { CANCEL_URL, fakeStripe, json, STRIPE_KEY, stripeApp, SUCCESS_URL } from "./stripe-fixtures.js";

let now = Date.parse(NOW);
const clock = { now: () => new Date(now) };
let h: ApiHarness, stripe: ReturnType<typeof fakeStripe>, app: ReturnType<typeof stripeApp>;
let onError: ReturnType<typeof vi.fn<(e: unknown) => void>>;
beforeAll(async () => { h = await createApiHarness({ clock }); });
afterAll(async () => h?.close());
beforeEach(() => {
  now = Date.parse(NOW);
  stripe = fakeStripe();
  onError = vi.fn<(e: unknown) => void>();
  app = stripeApp(h, { clock, stripe: stripe.client(), onError });
});

const topUp = (token: string, amount: unknown, key: string | null = randomUUID()) =>
  call(app, "POST", "/v1/wallet/top-ups", { token, body: { amount }, ...(key === null ? {} : { key }) });
const topUps = (tid: string) => rows<{ id: string; amount: string; status: string }>(
  h, "SELECT id, amount, status FROM wallet_topups WHERE tenant_id=$1 ORDER BY created_at, id", [tid]);

describe("wallet top-ups (S-1, S-2)", () => {
  it("records pending top-up, sends keyed Stripe Checkout request, replays URL, enforces auth/bounds", async () => {
    const res = await topUp(h.a.token, 2_500);
    expect(res.status).toBe(201);
    const body = createTopUpResponseSchema.parse(res.body);
    expect(body.topup).toEqual({
      id: body.topup.id, amount: 2_500, currency: "usd", status: "pending", refunded: 0, createdAt: NOW, paidAt: null,
    });
    expect(body.checkoutUrl).toBe([...stripe.sessions.values()][0]!.url);
    expect(stripe.calls).toHaveLength(1);
    const [req] = stripe.calls;
    expect(req!.url).toBe("https://stripe.fake.test/v1/checkout/sessions");
    expect(req!.headers).toMatchObject({
      Authorization: `Bearer ${STRIPE_KEY}`, "Idempotency-Key": `zst-${body.topup.id}`,
      "Content-Type": "application/x-www-form-urlencoded",
    });
    expect(Object.fromEntries(req!.form)).toEqual({
      mode: "payment", "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": "2500", "line_items[0][price_data][product_data][name]": "Message credit",
      success_url: SUCCESS_URL, cancel_url: CANCEL_URL, client_reference_id: body.topup.id,
      "metadata[zs_tenant]": h.a.tenantId, "metadata[zs_topup]": body.topup.id,
      "payment_intent_data[metadata][zs_tenant]": h.a.tenantId, "payment_intent_data[metadata][zs_topup]": body.topup.id,
      expires_at: String(Math.floor((Date.parse(NOW) + CHECKOUT_LIFETIME_MS) / 1000)),
    });
    expect(await topUps(h.a.tenantId)).toContainEqual({ id: body.topup.id, amount: "2500", status: "pending" });

    const before = await topUps(h.a.tenantId);
    expectErr(await topUp(h.a.token, 1_000, null), 400, "ValidationFailed");
    expect([stripe.calls.length, await topUps(h.a.tenantId)]).toEqual([1, before]);
    const key = randomUUID();
    const first = createTopUpResponseSchema.parse((await topUp(h.a.token, 1_200, key)).body);
    now += 5 * 60_000;
    const retry = await topUp(h.a.token, 1_200, key);
    expect([retry.status, createTopUpResponseSchema.parse(retry.body), stripe.calls.length]).toEqual([201, first, 2]);
    expect((await topUps(h.a.tenantId)).filter((r) => r.id === first.topup.id)).toHaveLength(1);
    expect(createTopUpResponseSchema.parse((await topUp(h.a.token, 1_200)).body).topup.id).not.toBe(first.topup.id);
    expect((await topUp(h.a.token, 1_500, key)).status).toBe(409);

    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expectErr(await topUp(staff.token, 1_000), 403, "Forbidden");
    expect([(await call(app, "GET", "/v1/wallet/top-ups", { token: staff.token })).status,
      (await call(app, "POST", "/v1/wallet/top-ups", { body: { amount: 1_000 }, key: randomUUID() })).status]).toEqual([403, 401]);
    expectErr(await call(stripeApp(h, { clock }), "POST", "/v1/wallet/top-ups",
      { token: h.a.token, key: randomUUID(), body: { amount: 1_000 } }), 404, "NotFound");
    const preBad = await topUps(h.a.tenantId);
    const badCalls = stripe.calls.length;
    for (const amount of [499, 50_001, 0, -100, 12.5, "1000", null, 100_000_001])
      expectErr(await topUp(h.a.token, amount), 400, "ValidationFailed");
    expect((await call(app, "POST", "/v1/wallet/top-ups",
      { token: h.a.token, key: randomUUID(), body: { amount: 1_000, currency: "eur" } })).status).toBe(400);
    expect([stripe.calls.length, await topUps(h.a.tenantId)]).toEqual([badCalls, preBad]);
    expect([(await topUp(h.a.token, 500)).status, (await topUp(h.a.token, 50_000)).status]).toEqual([201, 201]);
  });

  it.each([
    ["Stripe unreachable", () => { throw new TypeError("fetch failed"); }],
    ["Stripe 429", () => json(429, { error: { type: "rate_limit_error" } })],
    ["Stripe 500", () => json(500, { error: { type: "api_error" } })],
    ["Stripe 409 (key in flight)", () => json(409, { error: { type: "idempotency_error" } })],
    ["unreadable success", () => json(200, { id: "not-a-session" })],
  ])("returns 503 Retry-After on %s, succeeding on retry with same key", async (_label, answer) => {
    const key = randomUUID();
    stripe.answerNext(answer);
    const failed = await topUp(h.a.token, 3_000, key);
    expectErr(failed, 503, "Unavailable");
    expect([failed.headers.get("retry-after"), onError.mock.calls.length]).toEqual(["1", 0]);
    const pending = (await topUps(h.a.tenantId)).filter((r) => r.amount === "3000" && r.status === "pending");
    const retry = await topUp(h.a.token, 3_000, key);
    expect(retry.status).toBe(201);
    expect(pending.map((r) => r.id)).toContain(createTopUpResponseSchema.parse(retry.body).topup.id);
    expect(stripe.calls[1]!.body).toBe(stripe.calls[0]!.body);
  });

  it("maps 400 to 500 without leak, enforces retry window & closed status, and isolates listing", async () => {
    stripe.answerNext(() => json(400, { error: { type: "invalid_request_error", code: "parameter_invalid", message: "secret detail" } }));
    const res = await topUp(h.a.token, 4_000);
    expectErr(res, 500, "Internal");
    expect(JSON.stringify(res.body)).not.toMatch(/secret detail|parameter_invalid/);
    expect(onError.mock.calls[0]![0]).toMatchObject({ name: "StripeRequestFailed", code: "stripe_400_parameter_invalid", retry: false });

    const k1 = randomUUID();
    expect((await topUp(h.a.token, 1_000, k1)).status).toBe(201);
    now += CHECKOUT_RETRY_LIMIT_MS;
    expect((await topUp(h.a.token, 1_000, k1)).status).toBe(201);
    now += 1;
    expectErr(await topUp(h.a.token, 1_000, k1), 409, "Conflict", "topup_closed");
    now = Date.parse(NOW);
    const k2 = randomUUID();
    const first = createTopUpResponseSchema.parse((await topUp(h.a.token, 1_000, k2)).body);
    await svc(h, "UPDATE wallet_topups SET status='expired', updated_at=$3 WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, first.topup.id, new Date(now)]);
    expectErr(await topUp(h.a.token, 1_000, k2), 409, "Conflict", "topup_closed");
    expect(stripe.calls).toHaveLength(3);

    now += 10 * 60_000;
    const mineA = createTopUpResponseSchema.parse((await topUp(h.a.token, 777)).body).topup;
    now += 1_000;
    const mineB1 = createTopUpResponseSchema.parse((await topUp(h.b.token, 888)).body).topup;
    now += 1_000;
    const mineB2 = createTopUpResponseSchema.parse((await topUp(h.b.token, 999)).body).topup;
    const listOf = async (tok: string) =>
      ((await call(app, "GET", "/v1/wallet/top-ups", { token: tok })).body.items as unknown[]).map((i) => topUpSchema.parse(i));
    const [itemsA, itemsB] = [await listOf(h.a.token), await listOf(h.b.token)];
    const idsA = new Set(itemsA.map((i) => i.id));
    expect([itemsA[0]!.id, itemsB.slice(0, 2).map((i) => i.id), itemsB.every((i) => !idsA.has(i.id))])
      .toEqual([mineA.id, [mineB2.id, mineB1.id], true]);
    expect((await h.fixture.b.run((tx) => tx.query("SELECT id FROM wallet_topups WHERE id=$1", [mineA.id]))).rows).toEqual([]);
  });
});
