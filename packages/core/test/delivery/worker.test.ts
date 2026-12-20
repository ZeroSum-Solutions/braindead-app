// M3d delivery worker (delivery.md D-1..D-8, incl. D-8 rev 4 no-dedupe) against real Postgres.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MESSAGE_SEND_REQUESTED } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import {
  createFakeProvider, isPermanentIngestError, verifyUnsubscribeToken,
  type DeliveryProvider, type DeliveryReport, type ProviderLookupOutcome,
} from "../../src/index.js";
import { gate } from "./fakes.js";
import { has, PRICES, UNSUBSCRIBE_SECRET, useDeliverySuite } from "./helpers.js";

const HOUR = 3_600_000;
const s = useDeliverySuite();
const enqSend = async (w: ReturnType<typeof s.w>, q: "fail" | "reject" | "lose-reply" | "timeout" | "throw", cid?: string) => {
  const m = await s.send(cid ? { contactId: cid } : {}); s.h.provider.queue(q); await w.runOnce(); return m;
};
const sentBy = (did: string) => s.h.provider.delivered.filter((i) => i.request.deliveryId === did);
const noDedupe = (lookup = true) => createFakeProvider({ clock: s.h.clock, dedupeWindowMs: 0, outcomeWaitMs: 6 * HOUR, lookup });
const sends = (p: { calls: readonly { deliveryId: string }[] }, id: string) => p.calls.filter((c) => c.deliveryId === id).length;

describe("ingest, send, settle and retry (D-1, D-2, D-5, D-7)", () => {
  it("ingests once, deduplicates messageId, and marks invalid events processed", async () => {
    const { contactId, messageId } = await s.send();
    expect(await s.w().ingest()).toMatchObject({ ingested: 1, duplicates: 0, invalid: 0 });
    const d = await s.delIs(messageId, { status: "pending", channel: "email", attempts: 0, outcome_unknown: false });
    expect([d.idempotency_key, (await s.rows("SELECT processed_at FROM outbox WHERE tenant_id=$1 AND id=$2",
      [s.tenant, d.outbox_id]))[0]!.processed_at, await s.w().ingest()])
      .toEqual([`zsd-${d.id}`, s.h.clock.now(), has({ ingested: 0 })]);
    const dupId = randomUUID();
    await s.enq({ contactId, messageId: dupId }); await s.enq({ contactId, messageId: dupId, body: "Second request." });
    expect([await s.w().ingest(),
      (await s.rows("SELECT id FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [s.tenant, dupId])).length])
      .toEqual([has({ ingested: 1, duplicates: 1 }), 1]);
    await s.enq({ contactId, raw: { messageId: randomUUID(), channel: "fax" } });
    const reports: DeliveryReport[] = [];
    expect([await s.h.workerWith({}, { report: (e) => reports.push(e) }).ingest(), reports,
      (await s.rows<{ n: number }>("SELECT count(*)::int AS n FROM outbox WHERE event_type=$1 AND processed_at IS NULL",
        [MESSAGE_SEND_REQUESTED]))[0]!.n]).toEqual([
      has({ invalid: 1, ingested: 0 }), [has({ kind: "invalid_event", tenantId: s.tenant })], 0,
    ]);
  });

  it("sends email with unsubscribe token and SMS priced by segment with opt-out line", async () => {
    await s.h.credit(s.tenant, 100);
    const [before, em] = [await s.wal(), await s.send()];
    expect((await s.run()).results).toContainEqual({ outcome: "sent", providerMessageId: expect.stringMatching(/^fake-/) });
    const d = await s.delIs(em.messageId, { status: "sent", outcome_unknown: false, attempts: 1, lease_token: null });
    const sent = sentBy(d.id)[0]!, url = sent.request.headers["List-Unsubscribe"]!.slice(1, -1);
    expect([sent.request.headers["List-Unsubscribe-Post"], sent.request.text.includes(url),
      verifyUnsubscribeToken({ current: UNSUBSCRIBE_SECRET }, url.split("/").at(-1)!),
      await s.resv(d.id), (await s.att(d.id)).map((a) => [a.attempt, a.kind, a.outcome])])
      .toEqual(["List-Unsubscribe=One-Click", true, { tenantId: s.tenant, deliveryId: d.id }, ["captured"], [[1, "send", "accepted"]]]);
    const sm = await s.send({ phone: "+15555550101", consent: { sms: "granted" }, channel: "sms", body: "x".repeat(150) });
    await s.run();
    const sms = sentBy((await s.del(sm.messageId)).id)[0]!;
    expect([sms.request, sms.request.text.endsWith("\nReply STOP to opt out.")])
      .toEqual([has({ to: "+15555550101", subject: null, headers: {} }), true]);
    await s.walIs(before, -PRICES.email - 2 * PRICES.smsSegment);
  });

  it("retries definite failure with backoff, dead-letters reject, max_attempts and insufficient_funds", async () => {
    await s.h.credit(s.tenant, 100);
    const [before, w, cid] = [await s.wal(), s.w({ maxAttempts: 2 }), await s.h.contact(s.tenant)];
    const retry = await enqSend(w, "fail", cid);
    await s.delIs(retry.messageId, { status: "pending", attempts: 1, outcome_unknown: false, last_error: "fake_rate_limited" });
    expect((await w.runOnce()).claimed).toBe(0);
    await s.step(w, 1_000);
    const sent = await s.delIs(retry.messageId, { status: "sent", attempts: 2 });
    expect(await s.resv(sent.id)).toEqual(["captured", "released"]);
    await s.delIs((await enqSend(w, "reject", cid)).messageId,
      { status: "dead", final_reason: "provider_rejected", outcome_unknown: false });
    const cap = await s.enq({ contactId: cid }); s.h.provider.queue("fail", "fail");
    await w.runOnce(); await s.step(w, 60_000);
    await s.delIs(cap.messageId, { status: "dead", final_reason: "max_attempts", attempts: 2 });
    await s.walIs(before, -PRICES.email);
    const [poor, calls] = [await s.h.tenant(), s.h.provider.calls.length];
    const pm = await s.send({}, poor); await w.runOnce();
    await s.delIs(pm.messageId, { status: "pending", last_error: "insufficient_funds", attempts: 1 }, poor);
    await s.step(w, 60_000);
    await s.delIs(pm.messageId, { status: "dead", final_reason: "insufficient_funds" }, poor);
    expect(s.h.provider.calls.length).toBe(calls);
  });
});

describe("producer settlement hook, faults and hub review r1", () => {
  it("rolls back failed onSettled, reports sent/failed, and stops poison row at maxStepErrors", async () => {
    await s.h.credit(s.tenant, 50);
    const [before, settled, reports] = [await s.wal(), [] as [string, string][], [] as DeliveryReport[]];
    let fail = true;
    const w = s.h.workerWith({}, {
      onSettled: async (tx, tid, mid, outcome) => {
        const row = (await tx.query("SELECT status FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [tid, mid])).rows[0];
        if (fail) { fail = false; throw new Error("producer refused"); }
        settled.push([outcome, row.status]);
      },
    });
    const { contactId, messageId } = await s.send();
    expect((await w.runOnce()).results).toEqual([{ outcome: "error", error: "producer refused" }]);
    await s.delIs(messageId, { status: "uncertain", outcome_unknown: true, step_errors: 1 });
    await s.step(w, 1_001); await s.delIs(messageId, { status: "sent" });
    const blocked = await s.enq({ contactId, approve: false }); await w.runOnce();
    expect(settled).toEqual([["sent", "sent"], ["failed", "blocked"]]);
    await s.delIs(blocked.messageId, { status: "blocked" });
    const [poison, healthy] = [await s.enq({ contactId }), await s.send()];
    const pw = s.h.workerWith({ maxStepErrors: 3 }, {
      report: (e) => reports.push(e),
      onSettled: async (_tx, _t, mid) => { if (mid === poison.messageId) throw new Error("producer row gone"); },
    });
    expect((await pw.runOnce()).claimed).toBe(2); await s.delIs(healthy.messageId, { status: "sent" });
    for (let i = 0; i < 4; i += 1) await s.step(pw, 1_001);
    const dead = await s.delIs(poison.messageId, { status: "dead", final_reason: "worker_error", outcome_unknown: true, step_errors: 3 });
    expect([sentBy(dead.id).length, reports.filter((e) => e.kind === "step_failed").length]).toEqual([1, 3]);
    await s.walIs(before, -2 * PRICES.email, PRICES.email);
    await s.w().settleUnknown({ tenantId: s.tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "checked" });
    await s.walIs(before, -3 * PRICES.email);
  });

  it("records provider errors, blank code, rotation-safe resend and blocks provider swap", async () => {
    await s.h.credit(s.tenant, 50);
    const cid = await s.h.contact(s.tenant);
    const throwOnce = (err: () => never): DeliveryProvider => {
      let hit = false;
      return {
        name: s.h.provider.name, dedupeWindowMs: s.h.provider.dedupeWindowMs,
        send: (r, o) => { if (!hit) { hit = true; err(); } return s.h.provider.send(r, o); },
        lookup: (k, o) => s.h.provider.lookup!(k, o),
      };
    };
    for (const [err, exp] of [[() => { throw new Error("x".repeat(300)); }, `provider_error: ${"x".repeat(300)}`.slice(0, 200)],
      [() => { throw new Error(""); }, "provider_error:"]] as const) {
      const { messageId } = await s.enq({ contactId: cid });
      expect((await s.run({}, throwOnce(err))).results)
        .toEqual([{ outcome: "retry", status: "uncertain", reason: expect.any(String) }]);
      const row = await s.delIs(messageId, { status: "uncertain", outcome_unknown: true, last_error: exp });
      expect((await s.att(row.id)).map((a) => a.error_code)).toEqual([exp]);
    }
    const bMsg = await s.enq({ contactId: cid });
    await s.run({}, { ...s.h.provider, send: async () => ({ status: "failed", code: "" }) });
    await s.delIs(bMsg.messageId, { status: "pending", last_error: "unknown" });
    await s.delIs((await enqSend(s.w(), "throw", cid)).messageId,
      { status: "uncertain", outcome_unknown: true, last_error: "provider_error: fake provider connection reset" });
    const fresh = await s.h.tenant(); await s.h.credit(fresh, 50);
    const [fb, f1] = [await s.wal(fresh), await s.send({}, fresh)];
    s.h.provider.queue("lose-reply"); await s.run();
    await s.step(s.w({ unsubscribe: { secret: "rotated-secret-rotated-secret-rotated", baseUrl: "https://other.example.test/u" } }), 1_000);
    const r1 = await s.delIs(f1.messageId, { status: "sent" }, fresh);
    const calls = s.h.provider.calls.filter((c) => c.deliveryId === r1.id);
    expect([calls.length, calls[1], calls[0]!.text.includes("https://api.example.test/public/v1/unsubscribe/zsu1_")])
      .toEqual([2, calls[0], true]);
    const f2 = await s.enq({ contactId: f1.contactId }, fresh); s.h.provider.queue("lose-reply"); await s.run();
    const rep = createFakeProvider({ clock: s.h.clock, name: "replacement" });
    await s.step(s.w({}, rep), 1_000);
    expect([rep.calls.length, rep.lookups.length]).toEqual([0, 0]);
    await s.delIs(f2.messageId,
      { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true, last_error: "provider_changed" }, fresh);
    await s.walIs(fb, -PRICES.email, PRICES.email, fresh);
  });

  it.each(["max_attempts", "consent withdrawn", "window closed"] as const)(
    "failed retry after uncertain keeps outcome unknown (%s)", async (path) => {
      await s.h.credit(s.tenant, 50);
      const [before, { contactId, messageId }] = [await s.wal(), await s.send({ consent: { email: "granted" }, purpose: "marketing" })];
      const w = s.w({ maxAttempts: path === "max_attempts" ? 2 : 4 });
      s.h.provider.queue("lose-reply", "edge-fail"); await w.runOnce(); await s.step(w, 1_000);
      await s.delIs(messageId, { status: "uncertain", outcome_unknown: true, attempts: 2 });
      await s.walIs(before, 0, PRICES.email);
      if (path === "consent withdrawn") await s.h.setConsent(s.tenant, contactId, "email", "denied");
      const calls = s.h.provider.calls.length;
      await s.step(w, path === "window closed" ? 86_400_000 : 2_000);
      expect([s.h.provider.calls.length, s.h.provider.lookups.length, await s.cap()]).toEqual([calls, 1, 1]);
      await s.delIs(messageId, { status: "sent", outcome_unknown: false }); await s.walIs(before, -PRICES.email);
    });

  it("defers transient ingest DB errors, drops permanent ones, sends 20k body, and handles email changes", async () => {
    const { contactId, messageId } = await s.send();
    let failWith: string | null = "55P03";
    const flaky = <T>(w: (tx: Transaction) => Promise<T>) => s.svc((tx) => w({
      query: ((sql: string, p?: unknown[]) => {
        if (failWith && sql.includes("INSERT INTO message_deliveries")) {
          const c = failWith; failWith = null; return Promise.reject(Object.assign(new Error(`simulated ${c}`), { code: c }));
        }
        return tx.query(sql, p as never);
      }) as Transaction["query"],
    }));
    const reports: DeliveryReport[] = [];
    const w = s.h.workerWith({}, { service: flaky, report: (e) => reports.push(e) });
    expect([await w.ingest(), reports, await w.ingest()]).toEqual([
      has({ ingested: 0, invalid: 0, deferred: 1 }), [has({ kind: "ingest_deferred", error: "simulated 55P03" })],
      has({ ingested: 1, deferred: 0 }),
    ]);
    await s.delIs(messageId, { status: "pending" });
    failWith = "23514"; await s.enq({ contactId });
    expect([await w.ingest(), await s.rows("SELECT 1 FROM outbox WHERE tenant_id=$1 AND processed_at IS NULL", [s.tenant])])
      .toEqual([has({ ingested: 0, invalid: 1, deferred: 0 }), []]);
    await s.h.credit(s.tenant, 50);
    const big = await s.enq({ contactId, body: "\u0001".repeat(20_000) });
    await s.run(); await s.delIs(big.messageId, { status: "sent" });

    const [a, b] = [await s.send(), await s.send({ phone: "+15555550150" })];
    s.h.provider.queue("fail", "fail"); await s.run();
    const fixed = `fixed-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    await s.h.setEmail(s.tenant, a.contactId, fixed); await s.h.setEmail(s.tenant, b.contactId, null);
    await s.step(s.w(), 5_000);
    const sent = await s.delIs(a.messageId, { status: "sent", recipient_address: fixed });
    expect(sentBy(sent.id).map((i) => i.request.to)).toEqual([fixed]);
    await s.delIs(b.messageId, { status: "blocked", final_reason: "no_address" });

    for (const bound of [false, true]) {
      const [before, cid] = [await s.wal(), await s.h.contact(s.tenant)];
      const addr = (await s.rows<{ normalized_email: string }>(
        "SELECT normalized_email FROM crm_contacts WHERE id=$1", [cid]))[0]!.normalized_email;
      const msg = await s.enq({ contactId: cid, ...(bound ? { destination: addr } : {}) });
      s.h.provider.queue("timeout"); await s.run();
      if (bound) await s.delIs(msg.messageId, { bound_address: addr, outcome_unknown: true });
      await s.h.setEmail(s.tenant, cid, `new-${randomUUID().slice(0, 8)}@haldenrowe.example`);
      const [calls, lookups] = [s.h.provider.calls.length, s.h.provider.lookups.length];
      await s.step(s.w(), 5_000);
      expect([s.h.provider.calls.length, s.h.provider.lookups.length]).toEqual([calls, lookups + 1]);
      await s.delIs(msg.messageId,
        { status: "blocked", final_reason: bound ? "destination_changed" : "address_changed", outcome_unknown: false });
      await s.walIs(before);
    }
  });

  it.each([["23505", true], ["22001", true], ["55P03", false], ["57014", false], ["40P01", false], ["40001", false], [undefined, false]])(
    "isPermanentIngestError(%s) = %s", (code, exp) =>
      expect(isPermanentIngestError(code === undefined ? new Error("reset") : Object.assign(new Error("x"), { code }))).toBe(exp));
});

describe("crash and dedupe (D-3, D-7, D-8)", () => {
  it("stalled lease-lost dedupes, uncertain holds until lookup, blind settles once, and 2 workers disjoint", async () => {
    await s.h.credit(s.tenant, 1_000);
    const [before, m, first, g] = [await s.wal(), await s.send(), s.w(), gate()];
    await first.ingest(); const [lease] = await first.claim(1);
    s.h.provider.queue({ hold: g.wait, then: "lose-reply", reached: g.reached });
    const stalled = first.step(lease!); await g.arrived;
    const mid = await s.delIs(m.messageId, { status: "leased", outcome_unknown: true, attempts: 1 });
    await s.walIs(before, 0, PRICES.email);
    s.adv(60_001); const [taken] = await s.w().claim(10);
    expect(taken!.deliveryId).toBe(mid.id);
    const resend = s.w().step(taken!); g.release();
    expect([await resend, await stalled]).toEqual([has({ outcome: "sent" }), { outcome: "lost_lease" }]);
    const d = await s.delIs(m.messageId, { status: "sent", attempts: 2 });
    expect([sentBy(d.id).length, new Set(s.h.provider.calls.filter((c) => c.deliveryId === d.id).map((c) => c.idempotencyKey)).size,
      (await s.att(d.id)).map((a) => [a.outcome, a.error_code])])
      .toEqual([1, 1, [["uncertain", "lease_lost"], ["accepted", null]]]);
    await s.walIs(before, -PRICES.email);

    const w = s.w(), u = await enqSend(w, "lose-reply");
    await s.delIs(u.messageId, { status: "uncertain", outcome_unknown: true }); await s.walIs(before, -PRICES.email, PRICES.email);
    await s.step(w, 1_000); await s.delIs(u.messageId, { status: "sent", outcome_unknown: false });
    const [a, b] = [await enqSend(w, "lose-reply"), await enqSend(w, "timeout")];
    const calls = s.h.provider.calls.length; await s.step(w, 86_400_000);
    expect(s.h.provider.calls.length).toBe(calls);
    await s.delIs(a.messageId, { status: "sent", outcome_unknown: false });
    await s.delIs(b.messageId, { status: "dead", final_reason: "dedupe_window_expired", outcome_unknown: false });
    await s.walIs(before, -3 * PRICES.email);

    const [blind, b2, bm] = [createFakeProvider({ clock: s.h.clock, lookup: false }), await s.wal(), await s.send()];
    const bw = s.w({}, blind);
    blind.queue("timeout"); await bw.runOnce(); await s.step(bw, 86_400_000);
    const dead = await s.delIs(bm.messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    await s.walIs(b2, 0, PRICES.email);
    await bw.settleUnknown({ tenantId: s.tenant, deliveryId: dead.id, outcome: "not_sent" });
    await s.delIs(bm.messageId, { status: "dead", final_reason: "settled_not_sent", outcome_unknown: false });
    await expect(bw.settleUnknown({ tenantId: s.tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "x" }))
      .rejects.toMatchObject({ code: "Conflict" });
    await s.walIs(b2);

    const msgs = await Promise.all(Array.from({ length: 12 }, async () => (await s.send()).messageId));
    const [w1, w2] = [s.w(), s.w()];
    await w1.ingest(); const [c1, c2] = await Promise.all([w1.claim(8), w2.claim(8)]);
    const [ids1, ids2] = [c1, c2].map((cs) => cs.filter((c) => c.tenantId === s.tenant).map((c) => c.deliveryId));
    expect(ids1!.filter((id) => ids2!.includes(id))).toEqual([]);
    await Promise.all([...c1.map((c) => w1.step(c)), ...c2.map((c) => w2.step(c))]);
    while ((await w1.runOnce()).claimed > 0) { /* drain */ }
    for (const id of msgs) await s.delIs(id, { status: "sent" });
    const sentTo = s.h.provider.delivered.filter((i) => i.request.tenantId === s.tenant).map((i) => i.request.deliveryId);
    expect([new Set(sentTo).size, await s.cap()]).toEqual([sentTo.length, 15]);
  });
});

describe("unknown outcome without provider dedupe (D-8 rev 4)", () => {
  it("never resends a lost reply; lookup proves send and charges once", async () => {
    await s.h.credit(s.tenant, 100);
    const [p, before, { messageId }] = [noDedupe(), await s.wal(), await s.smsSend("See you at 3.")];
    const w = s.w({}, p);
    p.queue("lose-reply"); await w.runOnce();
    const u = await s.delIs(messageId, { status: "uncertain", outcome_unknown: true });
    await s.step(w, 1_000);
    await s.delIs(messageId, { status: "sent", outcome_unknown: false, provider_message_id: "fake-1" });
    expect([sends(p, u.id), p.delivered.length, p.lookups, (await s.att(u.id)).map((a) => [a.kind, a.outcome])])
      .toEqual([1, 1, [u.idempotency_key], [["send", "uncertain"], ["lookup", "accepted"]]]);
    await s.walIs(before, -PRICES.smsSegment);
  });

  it("releases on not_found lookup without resend, and retries definite refusals after 25h", async () => {
    await s.h.credit(s.tenant, 100);
    const [p, before, lost] = [noDedupe(), await s.wal(), await s.smsSend("See you at 3.")];
    const w = s.w({}, p);
    p.queue("timeout"); await w.runOnce(); await s.step(w, 1_000);
    const dead = await s.delIs(lost.messageId, { status: "dead", final_reason: "dedupe_window_expired", outcome_unknown: false });
    expect([sends(p, dead.id), await s.resv(dead.id)]).toEqual([1, ["released"]]);
    await s.walIs(before);
    const refused = await s.smsSend("See you at 3.");
    p.queue("fail"); await w.runOnce();
    await s.delIs(refused.messageId, { status: "pending", outcome_unknown: false });
    await s.step(w, 25 * HOUR);
    await s.delIs(refused.messageId, { status: "sent" });
    expect(p.delivered).toHaveLength(1);
  });

  it("backs off lookups without evidence, dead-letters held, and settles via settleUnknown", async () => {
    await s.h.credit(s.tenant, 100);
    const [p, before, { messageId }] = [noDedupe(false), await s.wal(), await s.smsSend("See you at 3.")];
    const w = s.w({}, p);
    p.queue("lose-reply"); await w.runOnce();
    const [first, waits] = [await s.del(messageId), [] as number[]];
    for (let i = 0; i < 4; i += 1) {
      s.set(((await s.del(messageId)).next_attempt_at as Date).getTime()); await w.runOnce();
      const row = await s.delIs(messageId, { status: "uncertain", outcome_unknown: true, last_error: "lookup_unsupported" });
      waits.push((row.next_attempt_at as Date).getTime() - s.h.clock.now().getTime());
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
    s.set((first.first_attempt_at as Date).getTime() + 6 * HOUR); await w.runOnce();
    const dead = await s.delIs(messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    expect(sends(p, first.id)).toBe(1); await s.walIs(before, 0, PRICES.smsSegment);
    await w.settleUnknown({ tenantId: s.tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "fake-1" });
    await s.walIs(before, -PRICES.smsSegment);
  });

  it("settles held sends once late evidence arrives (including after a worker crash mid-send)", async () => {
    await s.h.credit(s.tenant, 100);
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
    const [late, w] = [await s.smsSend("See you at 3."), s.w({}, p)];
    base.queue("lose-reply"); await w.runOnce();
    const row = await s.del(late.messageId);
    await s.step(w, 1_000); await s.delIs(late.messageId, { status: "uncertain", last_error: "no_evidence" });
    evidence.set(row.id, "SM0123456789abcdef0123456789abcdef");
    await s.step(w, HOUR);
    await s.delIs(late.messageId, { status: "sent", provider_message_id: "SM0123456789abcdef0123456789abcdef" });
    expect([sends(base, row.id), await s.resv(row.id)]).toEqual([1, ["captured"]]);

    mirror = true;
    const [crash, g] = [await s.smsSend("See you at 3."), gate()];
    base.queue({ hold: g.wait, then: "accept", reached: g.reached });
    const run = s.run({ workerId: `stalled-${randomUUID().slice(0, 4)}` }, p);
    await g.arrived; await s.step(s.w({}, p), 61_000);
    const cRow = await s.delIs(crash.messageId, { status: "uncertain", outcome_unknown: true, last_error: "no_evidence" });
    g.release(); await run; await s.step(s.w({}, p), 1_000);
    await s.delIs(crash.messageId, { status: "sent" });
    expect([sends(base, cRow.id), await s.resv(cRow.id)]).toEqual([1, ["captured"]]);
  });

  it("after a STOP lands on unknown sends, evidence still settles accepted and blocks unaccepted", async () => {
    await s.h.credit(s.tenant, 100);
    const p = noDedupe(), w = s.w({}, p);
    const a = await s.smsSend("See you at 3."); p.queue("lose-reply"); await w.runOnce();
    const b = await s.smsSend("See you at 3."); p.queue("timeout"); await w.runOnce();
    for (const mid of [a.messageId, b.messageId])
      await s.h.suppress(s.tenant, "sms", (await s.del(mid)).recipient_address, "stop", "test");
    await s.step(w, 1_000);
    await s.delIs(a.messageId, { status: "sent" });
    const blocked = await s.delIs(b.messageId, { status: "blocked", final_reason: "suppressed", outcome_unknown: false });
    expect([await s.resv(blocked.id), p.delivered.length]).toEqual([["released"], 1]);
  });
});
