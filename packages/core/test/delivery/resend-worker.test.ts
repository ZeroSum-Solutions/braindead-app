// M5: real delivery worker (M3d) with Resend adapter against Postgres and fake Resend.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createResendProvider, verifyUnsubscribeToken, type DeliveryWorkerConfig } from "../../src/index.js";
import { gate, startFakeResend, type FakeResend } from "./fakes.js";
import { PRICES, UNSUBSCRIBE_SECRET, useDeliverySuite } from "./helpers.js";

const [API_KEY, FROM, DAY_MS] = [`re_test_${randomBytes(16).toString("hex")}`, "Halden & Rowe <bookings@haldenrowe.example>", 86_400_000];
let server: FakeResend, settled: { messageId: string; outcome: "sent" | "failed" }[] = [];
const s = useDeliverySuite({
  credit: 100,
  each: async (h) => { settled = []; server = await startFakeResend({ apiKey: API_KEY, clock: h.clock }); },
  after: async () => { await server.close(); },
});
const rw = (over: Partial<DeliveryWorkerConfig> = {}) => s.h.workerWith(over, {
  email: createResendProvider({ config: { apiKey: API_KEY, from: FROM, baseUrl: server.url } }),
  onSettled: async (_tx, _t, messageId, outcome) => { settled.push({ messageId, outcome }); },
});
const rErr = (statusCode: number, name: string, message: string) => ({ respond: statusCode, body: { statusCode, name, message } });
const oneKeyBody = (key: string, slice = 0) => expect([
  new Set(server.received.slice(slice).map((i) => i.headers["idempotency-key"])),
  new Set(server.received.slice(slice).map((i) => i.raw)).size,
]).toEqual([new Set([key]), 1]);

describe("Resend as the worker's email provider", () => {
  it("sends once with unsubscribe headers/tags, captures once, and dedupes lost replies", async () => {
    const [before, { messageId }] = [await s.h.wallet(s.tenant), await s.send()];
    const run = await rw().runOnce(), sent = server.delivered[0]!;
    expect([server.delivered.length, run.results]).toEqual([1, [{ outcome: "sent", providerMessageId: sent.id }]]);
    const d = await s.delIs(messageId, { status: "sent", provider: "resend", provider_message_id: sent.id,
      attempts: 1, outcome_unknown: false, last_error: null });
    const body = sent.body as { from: string; to: string[]; subject: string; text: string; headers: Record<string, string>; tags: unknown };
    const unsub = body.headers["List-Unsubscribe"]!;
    expect([sent.idempotencyKey, body, body.headers["List-Unsubscribe-Post"], unsub, body.text.includes(unsub.slice(1, -1)),
      verifyUnsubscribeToken({ current: UNSUBSCRIBE_SECRET }, unsub.slice(1, -1).split("/").at(-1)!),
      body.tags, await s.h.captures(s.tenant), await s.h.attempts(s.tenant, d.id)]).toEqual([
      d.idempotency_key, expect.objectContaining({ from: FROM, to: [d.recipient_address], subject: d.subject,
        headers: d.request.headers, text: d.request.text }), "List-Unsubscribe=One-Click",
      expect.stringMatching(/^<https:\/\/api\.example\.test\/public\/v1\/unsubscribe\/zsu1_[^>]+>$/), true,
      { tenantId: s.tenant, deliveryId: d.id }, [{ name: "zs_tenant", value: s.tenant }, { name: "zs_delivery", value: d.id }],
      1, [{ attempt: 1, kind: "send", outcome: "accepted", error_code: null }],
    ]);
    await s.walIs(before, -PRICES.email);

    const [m2, w] = [await s.send(), rw()];
    server.queue("lose-reply"); await w.runOnce();
    const u = await s.delIs(m2.messageId, { status: "uncertain", outcome_unknown: true, attempts: 1,
      provider: "resend", provider_message_id: null });
    expect([u.last_error, (await w.runOnce()).claimed]).toEqual([expect.stringMatching(/^resend_network/), 0]);
    await s.walIs(before, -PRICES.email, PRICES.email);
    await s.step(w, 1_000);
    const d2 = await s.delIs(m2.messageId, { status: "sent", outcome_unknown: false, attempts: 2,
      provider_message_id: server.delivered[1]!.id });
    expect([server.received.length, server.delivered.length, await s.h.captures(s.tenant),
      (await s.h.attempts(s.tenant, d2.id)).map((r) => r.outcome)]).toEqual([3, 2, 2, ["uncertain", "accepted"]]);
    oneKeyBody(d2.idempotency_key, 1); await s.walIs(before, -2 * PRICES.email);
  });

  it("handles 409 concurrent during stalled lease, 429 retry, and 422 dead-letter", async () => {
    const [before, { messageId }, w1, g] = [await s.h.wallet(s.tenant), await s.send(), rw(), gate()];
    await w1.ingest(); const [lease] = await w1.claim(1);
    server.queue({ hold: g.wait, reached: g.reached });
    const stalled = w1.step(lease!); await g.arrived; s.h.clock.advance(60_001);
    const w2 = rw(); const [taken] = await w2.claim(10);
    expect([taken!.deliveryId, await w2.step(taken!)]).toEqual([(await s.h.delivery(s.tenant, messageId)).id,
      { outcome: "retry", status: "uncertain", reason: "resend_409_concurrent_idempotent_requests" }]);
    g.release(); expect([await stalled, server.delivered.length]).toEqual([{ outcome: "lost_lease" }, 1]);
    await s.walIs(before, 0, PRICES.email); await s.step(w2, 2_000);
    const d = await s.delIs(messageId, { status: "sent", attempts: 3, provider_message_id: server.delivered[0]!.id });
    expect([server.received.length, server.delivered.length, await s.h.captures(s.tenant), await s.h.attempts(s.tenant, d.id)]).toEqual([
      3, 1, 1, [{ attempt: 1, kind: "send", outcome: "uncertain", error_code: "lease_lost" },
        { attempt: 2, kind: "send", outcome: "uncertain", error_code: "resend_409_concurrent_idempotent_requests" },
        { attempt: 3, kind: "send", outcome: "accepted", error_code: null }]]);
    oneKeyBody(d.idempotency_key); await s.walIs(before, -PRICES.email);

    const ok = await s.send(); server.queue(rErr(429, "rate_limit_exceeded", "Too many.")); await w2.runOnce();
    const pend = await s.delIs(ok.messageId, { status: "pending", outcome_unknown: false, attempts: 1,
      last_error: "resend_429_rate_limit_exceeded" });
    expect(pend.next_attempt_at).toEqual(new Date(s.h.clock.now().getTime() + 1_000));
    await s.walIs(before, -PRICES.email); await s.step(w2, 1_000);
    const sent = await s.delIs(ok.messageId, { status: "sent", attempts: 2, provider_message_id: server.delivered[1]!.id });
    expect(await s.h.reservations(s.tenant, sent.id)).toEqual(["captured", "released"]);

    const bad = await s.send(); server.queue(rErr(422, "validation_error", "Invalid to.")); await w2.runOnce();
    const dead = await s.delIs(bad.messageId, { status: "dead", final_reason: "provider_rejected",
      outcome_unknown: false, provider_message_id: null });
    expect(await s.h.attempts(s.tenant, dead.id))
      .toEqual([{ attempt: 1, kind: "send", outcome: "rejected", error_code: "resend_422_validation_error" }]);
    await s.walIs(before, -2 * PRICES.email); expect((await s.step(w2, 60_000)).claimed).toBe(0);
  });

  it("429 after lost reply at cap ends outcome_unknown held and unsettled", async () => {
    const [before, { messageId }, w] = [await s.h.wallet(s.tenant), await s.send(), rw({ maxAttempts: 2 })];
    server.queue("lose-reply", rErr(429, "rate_limit_exceeded", "Too many."));
    await w.runOnce(); await s.step(w, 1_000);
    let d = await s.delIs(messageId,
      { status: "uncertain", outcome_unknown: true, attempts: 2, last_error: "resend_429_rate_limit_exceeded" });
    s.set((d.next_attempt_at as Date).getTime()); await w.runOnce();
    d = await s.delIs(messageId,
      { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true, last_error: "lookup_unsupported" });
    await s.walIs(before, 0, PRICES.email);
    expect([await s.h.reservations(s.tenant, d.id), settled.length, server.received.length, server.delivered.length,
      await s.h.captures(s.tenant), (await s.h.attempts(s.tenant, d.id)).map((r) => [r.kind, r.outcome])])
      .toEqual([["held"], 0, 2, 1, 0, [["send", "uncertain"], ["send", "failed"], ["lookup", "unknown"]]]);
    oneKeyBody(d.idempotency_key);
  });

  it("stops 500 resends at window end minus margin and dead-letters outcome_unknown held", async () => {
    const [before, { messageId }, w] = [await s.h.wallet(s.tenant), await s.send(), rw({ maxAttempts: 50, backoffMaxMs: 4 * 3_600_000 })];
    const { providerTimeoutMs, dedupeMarginMs } = w.config;
    server.setFallback(rErr(500, "internal_server_error", "Oops.")); await w.runOnce();
    let row = await s.h.delivery(s.tenant, messageId), last = { at: 0, calls: 0 };
    const windowEnd = (row.first_attempt_at as Date).getTime() + DAY_MS - dedupeMarginMs;
    for (let i = 0; i < 60 && row.status !== "dead"; i += 1) {
      expect(row).toMatchObject({ status: "uncertain", outcome_unknown: true, last_error: "resend_500_internal_server_error" });
      s.h.clock.set((row.next_attempt_at as Date).getTime());
      const c0 = server.received.length; await w.runOnce();
      last = { at: s.h.clock.now().getTime(), calls: server.received.length - c0 }; row = await s.h.delivery(s.tenant, messageId);
    }
    expect(row).toMatchObject({ status: "dead", final_reason: "outcome_unknown", outcome_unknown: true, last_error: "lookup_unsupported" });
    expect([last.calls, server.delivered.length, await s.h.captures(s.tenant), server.received.length]).toEqual([0, 0, 0, row.attempts]);
    expect(last.at + providerTimeoutMs).toBeGreaterThan(windowEnd);
    for (const r of server.received) expect(r.at + providerTimeoutMs).toBeLessThanOrEqual(windowEnd);
    expect(server.received.length).toBeGreaterThan(4); expect(row.attempts).toBeLessThan(50);
    oneKeyBody(row.idempotency_key); await s.walIs(before, 0, PRICES.email);
    const log = await s.h.attempts(s.tenant, row.id);
    expect([log.at(-1), log.filter((e) => e.kind === "send").length, (await s.step(w, DAY_MS)).claimed]).toEqual([
      expect.objectContaining({ kind: "lookup", outcome: "unknown", error_code: "lookup_unsupported" }), server.received.length, 0,
    ]);
  });
});
