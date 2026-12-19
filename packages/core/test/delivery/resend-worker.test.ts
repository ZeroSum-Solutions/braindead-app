// M5: real delivery worker (M3d) with Resend adapter against Postgres and fake Resend.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createResendProvider, verifyUnsubscribeToken, type DeliveryWorkerConfig } from "../../src/index.js";
import { gate, startFakeResend, type FakeResend } from "./fakes.js";
import { createDeliveryHarness, PRICES, UNSUBSCRIBE_SECRET, type DeliveryHarness } from "./helpers.js";

const [API_KEY, FROM, DAY_MS] = [`re_test_${randomBytes(16).toString("hex")}`, "Halden & Rowe <bookings@haldenrowe.example>", 86_400_000];
let h: DeliveryHarness, tenant: string, server: FakeResend;
let settled: { messageId: string; outcome: "sent" | "failed" }[] = [];
beforeAll(async () => { h = await createDeliveryHarness(); });
beforeEach(async () => {
  tenant = await h.tenant(); await h.credit(tenant, 100); settled = [];
  server = await startFakeResend({ apiKey: API_KEY, clock: h.clock });
});
afterEach(async () => { await server.close(); await h.reset(); });
afterAll(async () => { await h?.close(); });

const rw = (over: Partial<DeliveryWorkerConfig> = {}) => h.workerWith(over, {
  email: createResendProvider({ config: { apiKey: API_KEY, from: FROM, baseUrl: server.url } }),
  onSettled: async (_tx, _t, messageId, outcome) => { settled.push({ messageId, outcome }); },
});
const delIs = (mid: string, m: Record<string, unknown>) => h.delIs(tenant, mid, m);
const walIs = (b: { balance: number; reserved: number }, dBal = 0, dRes = 0) => h.walIs(tenant, b, dBal, dRes);
const enq = async () => h.enqueue(tenant, { contactId: await h.contact(tenant) });
const rErr = (statusCode: number, name: string, message: string) => ({ respond: statusCode, body: { statusCode, name, message } });
const oneKeyBody = (key: string) => {
  expect([new Set(server.received.map((i) => i.headers["idempotency-key"])),
    new Set(server.received.map((i) => i.raw)).size]).toEqual([new Set([key]), 1]);
};

describe("Resend as the worker's email provider", () => {
  it("sends once with unsubscribe headers/tags, captures once, and dedupes lost replies", async () => {
    const [before, { messageId }] = [await h.wallet(tenant), await enq()];
    const run = await rw().runOnce();
    const sent = server.delivered[0]!;
    expect([server.delivered.length, run.results]).toEqual([1, [{ outcome: "sent", providerMessageId: sent.id }]]);
    const d = await delIs(messageId, { status: "sent", provider: "resend", provider_message_id: sent.id,
      attempts: 1, outcome_unknown: false, last_error: null });
    const body = sent.body as { from: string; to: string[]; subject: string; text: string; headers: Record<string, string>; tags: unknown };
    expect([sent.idempotencyKey, body]).toEqual([d.idempotency_key, expect.objectContaining({
      from: FROM, to: [d.recipient_address], subject: d.subject, headers: d.request.headers, text: d.request.text,
    })]);
    const unsub = body.headers["List-Unsubscribe"]!;
    expect(body.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(unsub).toMatch(/^<https:\/\/api\.example\.test\/public\/v1\/unsubscribe\/zsu1_[^>]+>$/);
    expect(body.text).toContain(unsub.slice(1, -1));
    expect(verifyUnsubscribeToken({ current: UNSUBSCRIBE_SECRET }, unsub.slice(1, -1).split("/").at(-1)!))
      .toEqual({ tenantId: tenant, deliveryId: d.id });
    expect([body.tags, await h.captures(tenant), await h.attempts(tenant, d.id)]).toEqual([
      [{ name: "zs_tenant", value: tenant }, { name: "zs_delivery", value: d.id }], 1,
      [{ attempt: 1, kind: "send", outcome: "accepted", error_code: null }],
    ]);
    await walIs(before, -PRICES.email);

    const [m2, w] = [await enq(), rw()];
    server.queue("lose-reply"); await w.runOnce();
    const u = await delIs(m2.messageId, { status: "uncertain", outcome_unknown: true, attempts: 1,
      provider: "resend", provider_message_id: null });
    expect(u.last_error).toMatch(/^resend_network/);
    await walIs(before, -PRICES.email, PRICES.email);
    expect((await w.runOnce()).claimed).toBe(0);
    h.clock.advance(1_000); await w.runOnce();
    const d2 = await delIs(m2.messageId, { status: "sent", outcome_unknown: false, attempts: 2,
      provider_message_id: server.delivered[1]!.id });
    expect([server.received.length, server.delivered.length, await h.captures(tenant)]).toEqual([3, 2, 2]);
    expect(new Set(server.received.slice(1).map((i) => i.headers["idempotency-key"]))).toEqual(new Set([d2.idempotency_key]));
    expect(new Set(server.received.slice(1).map((i) => i.raw)).size).toBe(1);
    await walIs(before, -2 * PRICES.email);
    expect((await h.attempts(tenant, d2.id)).map((r) => r.outcome)).toEqual(["uncertain", "accepted"]);
  });

  it("handles 409 concurrent during stalled lease, 429 retry, and 422 dead-letter", async () => {
    const [before, { messageId }, w1, g] = [await h.wallet(tenant), await enq(), rw(), gate()];
    await w1.ingest(); const [lease] = await w1.claim(1);
    server.queue({ hold: g.wait, reached: g.reached });
    const stalled = w1.step(lease!); await g.arrived; h.clock.advance(60_001);
    const w2 = rw(); const [taken] = await w2.claim(10);
    expect(taken!.deliveryId).toBe((await h.delivery(tenant, messageId)).id);
    expect(await w2.step(taken!)).toEqual({ outcome: "retry", status: "uncertain", reason: "resend_409_concurrent_idempotent_requests" });
    g.release(); expect([await stalled, server.delivered.length]).toEqual([{ outcome: "lost_lease" }, 1]);
    await walIs(before, 0, PRICES.email); h.clock.advance(2_000); await w2.runOnce();
    const d = await delIs(messageId, { status: "sent", attempts: 3, provider_message_id: server.delivered[0]!.id });
    expect([server.received.length, server.delivered.length, await h.captures(tenant)]).toEqual([3, 1, 1]);
    oneKeyBody(d.idempotency_key); await walIs(before, -PRICES.email);
    expect(await h.attempts(tenant, d.id)).toEqual([
      { attempt: 1, kind: "send", outcome: "uncertain", error_code: "lease_lost" },
      { attempt: 2, kind: "send", outcome: "uncertain", error_code: "resend_409_concurrent_idempotent_requests" },
      { attempt: 3, kind: "send", outcome: "accepted", error_code: null },
    ]);

    const ok = await enq(); server.queue(rErr(429, "rate_limit_exceeded", "Too many.")); await w2.runOnce();
    const pend = await delIs(ok.messageId, { status: "pending", outcome_unknown: false, attempts: 1,
      last_error: "resend_429_rate_limit_exceeded" });
    expect(pend.next_attempt_at).toEqual(new Date(h.clock.now().getTime() + 1_000));
    await walIs(before, -PRICES.email); h.clock.advance(1_000); await w2.runOnce();
    const sent = await delIs(ok.messageId, { status: "sent", attempts: 2, provider_message_id: server.delivered[1]!.id });
    expect(await h.reservations(tenant, sent.id)).toEqual(["captured", "released"]);

    const bad = await enq(); server.queue(rErr(422, "validation_error", "Invalid to.")); await w2.runOnce();
    const dead = await delIs(bad.messageId, { status: "dead", final_reason: "provider_rejected",
      outcome_unknown: false, provider_message_id: null });
    expect(await h.attempts(tenant, dead.id))
      .toEqual([{ attempt: 1, kind: "send", outcome: "rejected", error_code: "resend_422_validation_error" }]);
    await walIs(before, -2 * PRICES.email); h.clock.advance(60_000); expect((await w2.runOnce()).claimed).toBe(0);
  });

  it("429 after lost reply at cap ends outcome_unknown held and unsettled", async () => {
    const [before, { messageId }, w] = [await h.wallet(tenant), await enq(), rw({ maxAttempts: 2 })];
    server.queue("lose-reply", rErr(429, "rate_limit_exceeded", "Too many."));
    await w.runOnce(); h.clock.advance(1_000); await w.runOnce();
    let d = await delIs(messageId, { status: "uncertain", outcome_unknown: true, attempts: 2,
      last_error: "resend_429_rate_limit_exceeded" });
    h.clock.set((d.next_attempt_at as Date).getTime()); await w.runOnce();
    d = await delIs(messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true,
      last_error: "lookup_unsupported" });
    await walIs(before, 0, PRICES.email);
    expect([await h.reservations(tenant, d.id), settled.length, server.received.length, server.delivered.length, await h.captures(tenant)])
      .toEqual([["held"], 0, 2, 1, 0]);
    oneKeyBody(d.idempotency_key);
    expect((await h.attempts(tenant, d.id)).map((r) => [r.kind, r.outcome]))
      .toEqual([["send", "uncertain"], ["send", "failed"], ["lookup", "unknown"]]);
  });

  it("stops 500 resends at window end minus margin and dead-letters outcome_unknown held", async () => {
    const [before, { messageId }, w] = [await h.wallet(tenant), await enq(), rw({ maxAttempts: 50, backoffMaxMs: 4 * 3_600_000 })];
    const { providerTimeoutMs, dedupeMarginMs } = w.config;
    server.setFallback(rErr(500, "internal_server_error", "Oops.")); await w.runOnce();
    let row = await h.delivery(tenant, messageId), last = { at: 0, calls: 0 };
    const windowEnd = (row.first_attempt_at as Date).getTime() + DAY_MS - dedupeMarginMs;
    for (let i = 0; i < 60 && row.status !== "dead"; i += 1) {
      expect(row).toMatchObject({ status: "uncertain", outcome_unknown: true, last_error: "resend_500_internal_server_error" });
      h.clock.set((row.next_attempt_at as Date).getTime());
      const c0 = server.received.length; await w.runOnce();
      last = { at: h.clock.now().getTime(), calls: server.received.length - c0 }; row = await h.delivery(tenant, messageId);
    }
    expect(row).toMatchObject({ status: "dead", final_reason: "outcome_unknown", outcome_unknown: true, last_error: "lookup_unsupported" });
    expect([last.calls, server.delivered.length, await h.captures(tenant), server.received.length]).toEqual([0, 0, 0, row.attempts]);
    expect(last.at + providerTimeoutMs).toBeGreaterThan(windowEnd);
    for (const r of server.received) expect(r.at + providerTimeoutMs).toBeLessThanOrEqual(windowEnd);
    expect(server.received.length).toBeGreaterThan(4); expect(row.attempts).toBeLessThan(50);
    oneKeyBody(row.idempotency_key); await walIs(before, 0, PRICES.email);
    const log = await h.attempts(tenant, row.id);
    expect([log.at(-1), log.filter((e) => e.kind === "send").length]).toEqual([
      expect.objectContaining({ kind: "lookup", outcome: "unknown", error_code: "lookup_unsupported" }), server.received.length,
    ]);
    h.clock.advance(DAY_MS); expect((await w.runOnce()).claimed).toBe(0);
  });
});
