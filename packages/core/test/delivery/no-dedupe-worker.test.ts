// delivery.md D-8 rev 4: providers without dedupe (Twilio) never get a resend after unknown outcome.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeProvider, type DeliveryProvider, type ProviderLookupOutcome } from "../../src/index.js";
import { gate } from "./fakes.js";
import { createDeliveryHarness, PRICES, type DeliveryHarness } from "./helpers.js";

const HOUR = 3_600_000;
let h: DeliveryHarness, tenant: string;
beforeAll(async () => { h = await createDeliveryHarness(); });
beforeEach(async () => { tenant = await h.tenant(); await h.credit(tenant, 100); });
afterEach(async () => { await h.reset(); });
afterAll(async () => { await h?.close(); });

const noDedupe = (lookup = true) => createFakeProvider({ clock: h.clock, dedupeWindowMs: 0, outcomeWaitMs: 6 * HOUR, lookup });
const smsSend = async () => h.enqueue(tenant, {
  contactId: await h.contact(tenant, {
    phone: `+1555555${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`, consent: { sms: "granted" },
  }), channel: "sms", body: "See you at 3.",
});
const sends = (p: { calls: readonly { deliveryId: string }[] }, id: string) => p.calls.filter((c) => c.deliveryId === id).length;
const delIs = (mid: string, m: Record<string, unknown>) => h.delIs(tenant, mid, m);
const adv = async (w: ReturnType<DeliveryHarness["worker"]>, ms: number) => { h.clock.advance(ms); await w.runOnce(); };

describe("unknown outcome without provider dedupe (D-8 rev 4)", () => {
  it("never resends a lost reply; lookup proves send and charges once", async () => {
    const [p, before, { messageId }] = [noDedupe(), await h.wallet(tenant), await smsSend()];
    const w = h.worker({}, p);
    p.queue("lose-reply"); await w.runOnce();
    const u = await delIs(messageId, { status: "uncertain", outcome_unknown: true });
    await adv(w, 1_000);
    await delIs(messageId, { status: "sent", outcome_unknown: false, provider_message_id: "fake-1" });
    expect([sends(p, u.id), p.delivered.length, p.lookups]).toEqual([1, 1, [u.idempotency_key]]);
    await h.walIs(tenant, before, -PRICES.smsSegment);
    expect((await h.attempts(tenant, u.id)).map((a) => [a.kind, a.outcome])).toEqual([["send", "uncertain"], ["lookup", "accepted"]]);
  });

  it("releases on not_found lookup without resend, and retries definite refusals after 25h", async () => {
    const [p, before, lost] = [noDedupe(), await h.wallet(tenant), await smsSend()];
    const w = h.worker({}, p);
    p.queue("timeout"); await w.runOnce(); await adv(w, 1_000);
    const dead = await delIs(lost.messageId, { status: "dead", final_reason: "dedupe_window_expired", outcome_unknown: false });
    expect([sends(p, dead.id), await h.reservations(tenant, dead.id)]).toEqual([1, ["released"]]);
    await h.walIs(tenant, before);
    const refused = await smsSend();
    p.queue("fail"); await w.runOnce();
    await delIs(refused.messageId, { status: "pending", outcome_unknown: false });
    await adv(w, 25 * HOUR);
    await delIs(refused.messageId, { status: "sent" });
    expect(p.delivered).toHaveLength(1);
  });

  it("backs off lookups without evidence, dead-letters held, and settles via settleUnknown", async () => {
    const [p, before, { messageId }] = [noDedupe(false), await h.wallet(tenant), await smsSend()];
    const w = h.worker({}, p);
    p.queue("lose-reply"); await w.runOnce();
    const first = await h.delivery(tenant, messageId);
    const waits: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      h.clock.set(((await h.delivery(tenant, messageId)).next_attempt_at as Date).getTime()); await w.runOnce();
      const row = await delIs(messageId, { status: "uncertain", outcome_unknown: true, last_error: "lookup_unsupported" });
      waits.push((row.next_attempt_at as Date).getTime() - h.clock.now().getTime());
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
    h.clock.set((first.first_attempt_at as Date).getTime() + 6 * HOUR); await w.runOnce();
    const dead = await delIs(messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    expect(sends(p, first.id)).toBe(1);
    await h.walIs(tenant, before, 0, PRICES.smsSegment);
    await w.settleUnknown({ tenantId: tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "fake-1" });
    await h.walIs(tenant, before, -PRICES.smsSegment);
  });

  it("settles held sends once late evidence arrives (including after a worker crash mid-send)", async () => {
    const [evidence, base] = [new Map<string, string>(), noDedupe(false)];
    let mirror = false;
    const p: DeliveryProvider = {
      name: base.name, dedupeWindowMs: 0, outcomeWaitMs: 6 * HOUR, send: base.send,
      async lookup(_k, { deliveryId }): Promise<ProviderLookupOutcome> {
        const sid = evidence.get(deliveryId)
          ?? (mirror ? base.delivered.find((d) => d.request.deliveryId === deliveryId)?.providerMessageId : undefined);
        return sid ? { status: "accepted", providerMessageId: sid } : { status: "unknown", code: "no_evidence" };
      },
    };
    const [late, w] = [await smsSend(), h.worker({}, p)];
    base.queue("lose-reply"); await w.runOnce();
    const row = await h.delivery(tenant, late.messageId);
    await adv(w, 1_000);
    await delIs(late.messageId, { status: "uncertain", last_error: "no_evidence" });
    evidence.set(row.id, "SM0123456789abcdef0123456789abcdef");
    await adv(w, HOUR);
    await delIs(late.messageId, { status: "sent", provider_message_id: "SM0123456789abcdef0123456789abcdef" });
    expect([sends(base, row.id), await h.reservations(tenant, row.id)]).toEqual([1, ["captured"]]);

    mirror = true;
    const [crash, g] = [await smsSend(), gate()];
    base.queue({ hold: g.wait, then: "accept", reached: g.reached });
    const run = h.worker({ workerId: `stalled-${randomUUID().slice(0, 4)}` }, p).runOnce();
    await g.arrived; await adv(h.worker({}, p), 61_000);
    const cRow = await delIs(crash.messageId, { status: "uncertain", outcome_unknown: true, last_error: "no_evidence" });
    g.release(); await run; await adv(h.worker({}, p), 1_000);
    await delIs(crash.messageId, { status: "sent" });
    expect([sends(base, cRow.id), await h.reservations(tenant, cRow.id)]).toEqual([1, ["captured"]]);
  });

  it("after a STOP lands on unknown sends, evidence still settles accepted and blocks unaccepted", async () => {
    const p = noDedupe();
    const w = h.worker({}, p);
    const a = await smsSend(); p.queue("lose-reply"); await w.runOnce();
    const b = await smsSend(); p.queue("timeout"); await w.runOnce();
    for (const mid of [a.messageId, b.messageId])
      await h.suppress(tenant, "sms", (await h.delivery(tenant, mid)).recipient_address, "stop", "test");
    await adv(w, 1_000);
    await delIs(a.messageId, { status: "sent" });
    const blocked = await delIs(b.messageId, { status: "blocked", final_reason: "suppressed", outcome_unknown: false });
    expect([await h.reservations(tenant, blocked.id), p.delivered.length]).toEqual([["released"], 1]);
  });
});
