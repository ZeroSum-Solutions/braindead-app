// M3d delivery worker (delivery.md D-1..D-8) against real Postgres as the service role.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MESSAGE_SEND_REQUESTED } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import {
  createFakeProvider, isPermanentIngestError, verifyUnsubscribeToken, type DeliveryProvider, type DeliveryReport,
} from "../../src/index.js";
import { gate } from "./fakes.js";
import { createDeliveryHarness, PRICES, UNSUBSCRIBE_SECRET, type DeliveryHarness } from "./helpers.js";

let h: DeliveryHarness, tenant: string;
beforeAll(async () => { h = await createDeliveryHarness(); });
beforeEach(async () => { tenant = await h.tenant(); });
afterEach(async () => { await h.reset(); });
afterAll(async () => { await h?.close(); });

const delIs = (mid: string, m: Record<string, unknown>, tid = tenant) => h.delIs(tid, mid, m);
const walIs = (b: { balance: number; reserved: number }, dBal = 0, dRes = 0) => h.walIs(tenant, b, dBal, dRes);
const step = async (w: ReturnType<DeliveryHarness["worker"]>, ms: number) => { h.clock.advance(ms); return w.runOnce(); };
const send = async (opts: Partial<Parameters<DeliveryHarness["enqueue"]>[1]> & {
  email?: string | null; phone?: string | null; consent?: { email?: "granted" | "denied"; sms?: "granted" | "denied" };
} = {}, tid = tenant) => {
  const contactId = opts.contactId ?? await h.contact(tid, opts);
  return { contactId, ...(await h.enqueue(tid, { ...opts, contactId })) };
};
const enqSend = async (
  w: ReturnType<DeliveryHarness["worker"]>, q: "fail" | "reject" | "lose-reply" | "timeout" | "throw", cid?: string,
) => {
  const m = await send(cid ? { contactId: cid } : {});
  h.provider.queue(q); await w.runOnce(); return m;
};

describe("ingest, send, settle and retry (D-1, D-2, D-5, D-7)", () => {
  it("ingests once, deduplicates messageId, and marks invalid events processed", async () => {
    const { contactId, messageId } = await send();
    expect(await h.worker().ingest()).toMatchObject({ ingested: 1, duplicates: 0, invalid: 0 });
    const d = await delIs(messageId, { status: "pending", channel: "email", attempts: 0, outcome_unknown: false });
    expect(d.idempotency_key).toBe(`zsd-${d.id}`);
    expect((await h.rows("SELECT processed_at FROM outbox WHERE tenant_id=$1 AND id=$2", [tenant, d.outbox_id]))[0]!.processed_at)
      .toEqual(h.clock.now());
    expect(await h.worker().ingest()).toMatchObject({ ingested: 0 });
    const dupId = randomUUID();
    await h.enqueue(tenant, { contactId, messageId: dupId });
    await h.enqueue(tenant, { contactId, messageId: dupId, body: "Second request." });
    expect(await h.worker().ingest()).toMatchObject({ ingested: 1, duplicates: 1 });
    expect(await h.rows("SELECT id FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [tenant, dupId])).toHaveLength(1);
    await h.enqueue(tenant, { contactId, raw: { messageId: randomUUID(), channel: "fax" } });
    const reports: DeliveryReport[] = [];
    expect(await h.workerWith({}, { report: (e) => reports.push(e) }).ingest()).toMatchObject({ invalid: 1, ingested: 0 });
    expect(reports).toEqual([expect.objectContaining({ kind: "invalid_event", tenantId: tenant })]);
    const left = await h.rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox WHERE event_type=$1 AND processed_at IS NULL", [MESSAGE_SEND_REQUESTED]);
    expect(left[0]!.n).toBe(0);
  });

  it("sends email with unsubscribe token and SMS priced by segment with opt-out line", async () => {
    await h.credit(tenant, 100);
    const [before, em] = [await h.wallet(tenant), await send()];
    expect((await h.worker().runOnce()).results).toContainEqual({ outcome: "sent", providerMessageId: expect.stringMatching(/^fake-/) });
    const d = await delIs(em.messageId, { status: "sent", outcome_unknown: false, attempts: 1, lease_token: null });
    const sent = h.provider.delivered.find((i) => i.request.deliveryId === d.id)!;
    const url = sent.request.headers["List-Unsubscribe"]!.slice(1, -1);
    expect([sent.request.headers["List-Unsubscribe-Post"], sent.request.text.includes(url)]).toEqual(["List-Unsubscribe=One-Click", true]);
    expect(verifyUnsubscribeToken({ current: UNSUBSCRIBE_SECRET }, url.split("/").at(-1)!)).toEqual({ tenantId: tenant, deliveryId: d.id });
    expect([await h.reservations(tenant, d.id), (await h.attempts(tenant, d.id)).map((a) => [a.attempt, a.kind, a.outcome])])
      .toEqual([["captured"], [[1, "send", "accepted"]]]);

    const sm = await send({ phone: "+15555550101", consent: { sms: "granted" }, channel: "sms", body: "x".repeat(150) });
    await h.worker().runOnce();
    const sd = await h.delivery(tenant, sm.messageId);
    const sms = h.provider.delivered.find((i) => i.request.deliveryId === sd.id)!;
    expect(sms.request).toMatchObject({ to: "+15555550101", subject: null, headers: {} });
    expect(sms.request.text.endsWith("\nReply STOP to opt out.")).toBe(true);
    await walIs(before, -PRICES.email - 2 * PRICES.smsSegment);
  });

  it("retries definite failure with backoff, dead-letters reject, max_attempts and insufficient_funds", async () => {
    await h.credit(tenant, 100);
    const [before, w, cid] = [await h.wallet(tenant), h.worker({ maxAttempts: 2 }), await h.contact(tenant)];
    const retry = await enqSend(w, "fail", cid);
    await delIs(retry.messageId, { status: "pending", attempts: 1, outcome_unknown: false, last_error: "fake_rate_limited" });
    expect((await w.runOnce()).claimed).toBe(0);
    await step(w, 1_000);
    const sent = await delIs(retry.messageId, { status: "sent", attempts: 2 });
    expect(await h.reservations(tenant, sent.id)).toEqual(["captured", "released"]);
    await delIs((await enqSend(w, "reject", cid)).messageId, { status: "dead", final_reason: "provider_rejected", outcome_unknown: false });
    const cap = await h.enqueue(tenant, { contactId: cid }); h.provider.queue("fail", "fail"); await w.runOnce(); await step(w, 60_000);
    await delIs(cap.messageId, { status: "dead", final_reason: "max_attempts", attempts: 2 });
    await walIs(before, -PRICES.email);
    const [poor, calls] = [await h.tenant(), h.provider.calls.length];
    const pm = await send({}, poor); await w.runOnce();
    await delIs(pm.messageId, { status: "pending", last_error: "insufficient_funds", attempts: 1 }, poor);
    await step(w, 60_000);
    await delIs(pm.messageId, { status: "dead", final_reason: "insufficient_funds" }, poor);
    expect(h.provider.calls.length).toBe(calls);
  });
});

describe("producer settlement hook, faults and hub review r1", () => {
  it("rolls back failed onSettled, reports sent/failed, and stops poison row at maxStepErrors", async () => {
    await h.credit(tenant, 50);
    const [before, settled, reports] = [await h.wallet(tenant), [] as [string, string][], [] as DeliveryReport[]];
    let fail = true;
    const w = h.workerWith({}, {
      onSettled: async (tx, tid, mid, outcome) => {
        const row = (await tx.query("SELECT status FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [tid, mid])).rows[0];
        if (fail) { fail = false; throw new Error("producer refused"); }
        settled.push([outcome, row.status]);
      },
    });
    const { contactId, messageId } = await send();
    expect((await w.runOnce()).results).toEqual([{ outcome: "error", error: "producer refused" }]);
    await delIs(messageId, { status: "uncertain", outcome_unknown: true, step_errors: 1 });
    await step(w, 1_001); await delIs(messageId, { status: "sent" });
    const blocked = await h.enqueue(tenant, { contactId, approve: false }); await w.runOnce();
    expect(settled).toEqual([["sent", "sent"], ["failed", "blocked"]]);
    await delIs(blocked.messageId, { status: "blocked" });
    const [poison, healthy] = [await h.enqueue(tenant, { contactId }), await send()];
    const pw = h.workerWith({ maxStepErrors: 3 }, {
      report: (e) => reports.push(e),
      onSettled: async (_tx, _t, mid) => { if (mid === poison.messageId) throw new Error("producer row gone"); },
    });
    expect((await pw.runOnce()).claimed).toBe(2); await delIs(healthy.messageId, { status: "sent" });
    for (let i = 0; i < 4; i += 1) await step(pw, 1_001);
    const dead = await delIs(poison.messageId, { status: "dead", final_reason: "worker_error", outcome_unknown: true, step_errors: 3 });
    expect([h.provider.delivered.filter((i) => i.request.deliveryId === dead.id).length,
      reports.filter((e) => e.kind === "step_failed").length]).toEqual([1, 3]);
    await walIs(before, -2 * PRICES.email, PRICES.email);
    await h.worker().settleUnknown({ tenantId: tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "checked" });
    await walIs(before, -3 * PRICES.email);
  });

  it("records provider errors, blank code, rotation-safe resend and blocks provider swap", async () => {
    await h.credit(tenant, 50);
    const cid = await h.contact(tenant);
    const throwOnce = (err: () => never): DeliveryProvider => {
      let hit = false;
      return { name: h.provider.name, dedupeWindowMs: h.provider.dedupeWindowMs,
        send: (r, o) => { if (!hit) { hit = true; err(); } return h.provider.send(r, o); }, lookup: (k, o) => h.provider.lookup!(k, o) };
    };
    for (const [err, exp] of [[() => { throw new Error("x".repeat(300)); }, `provider_error: ${"x".repeat(300)}`.slice(0, 200)],
      [() => { throw new Error(""); }, "provider_error:"]] as const) {
      const { messageId } = await h.enqueue(tenant, { contactId: cid });
      expect((await h.worker({}, throwOnce(err)).runOnce()).results)
        .toEqual([{ outcome: "retry", status: "uncertain", reason: expect.any(String) }]);
      const row = await delIs(messageId, { status: "uncertain", outcome_unknown: true, last_error: exp });
      expect((await h.attempts(tenant, row.id)).map((a) => a.error_code)).toEqual([exp]);
    }
    const bMsg = await h.enqueue(tenant, { contactId: cid });
    await h.worker({}, { ...h.provider, send: async () => ({ status: "failed", code: "" }) }).runOnce();
    await delIs(bMsg.messageId, { status: "pending", last_error: "unknown" });
    await delIs((await enqSend(h.worker(), "throw", cid)).messageId,
      { status: "uncertain", outcome_unknown: true, last_error: "provider_error: fake provider connection reset" });
    const fresh = await h.tenant(); await h.credit(fresh, 50);
    const [fb, f1] = [await h.wallet(fresh), await send({}, fresh)];
    h.provider.queue("lose-reply"); await h.worker().runOnce();
    await step(h.worker(
      { unsubscribe: { secret: "rotated-secret-rotated-secret-rotated", baseUrl: "https://other.example.test/u" } }), 1_000);
    const r1 = await delIs(f1.messageId, { status: "sent" }, fresh);
    const calls = h.provider.calls.filter((c) => c.deliveryId === r1.id);
    expect([calls.length, calls[1]]).toEqual([2, calls[0]]);
    expect(calls[0]!.text).toContain("https://api.example.test/public/v1/unsubscribe/zsu1_");
    const f2 = await h.enqueue(fresh, { contactId: f1.contactId }); h.provider.queue("lose-reply"); await h.worker().runOnce();
    const rep = createFakeProvider({ clock: h.clock, name: "replacement" });
    await step(h.worker({}, rep), 1_000);
    expect([rep.calls.length, rep.lookups.length]).toEqual([0, 0]);
    await delIs(f2.messageId,
      { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true, last_error: "provider_changed" }, fresh);
    await h.walIs(fresh, fb, -PRICES.email, PRICES.email);
  });

  it.each(["max_attempts", "consent withdrawn", "window closed"] as const)(
    "failed retry after uncertain keeps outcome unknown (%s)", async (path) => {
      await h.credit(tenant, 50);
      const [before, { contactId, messageId }] = [
        await h.wallet(tenant), await send({ consent: { email: "granted" }, purpose: "marketing" }),
      ];
      const w = h.worker({ maxAttempts: path === "max_attempts" ? 2 : 4 });
      h.provider.queue("lose-reply", "edge-fail"); await w.runOnce(); await step(w, 1_000);
      await delIs(messageId, { status: "uncertain", outcome_unknown: true, attempts: 2 });
      await walIs(before, 0, PRICES.email);
      if (path === "consent withdrawn") await h.setConsent(tenant, contactId, "email", "denied");
      const calls = h.provider.calls.length;
      await step(w, path === "window closed" ? 86_400_000 : 2_000);
      expect([h.provider.calls.length, h.provider.lookups.length, await h.captures(tenant)]).toEqual([calls, 1, 1]);
      await delIs(messageId, { status: "sent", outcome_unknown: false }); await walIs(before, -PRICES.email);
    });

  it("defers transient ingest DB errors, drops permanent ones, sends 20k body, and handles email changes", async () => {
    const { contactId, messageId } = await send();
    let failWith: string | null = "55P03";
    const flaky = <T>(w: (tx: Transaction) => Promise<T>) => h.service((tx) => w(new Proxy(tx, {
      get(t, k, r) {
        if (k !== "query") { const v = Reflect.get(t, k, r); return typeof v === "function" ? v.bind(t) : v; }
        return (sql: string, p?: unknown[]) => {
          if (failWith && sql.includes("INSERT INTO message_deliveries")) {
            const c = failWith; failWith = null; return Promise.reject(Object.assign(new Error(`simulated ${c}`), { code: c }));
          }
          return t.query(sql, p as never);
        };
      },
    })));
    const reports: DeliveryReport[] = [];
    const w = h.workerWith({}, { service: flaky, report: (e) => reports.push(e) });
    expect(await w.ingest()).toMatchObject({ ingested: 0, invalid: 0, deferred: 1 });
    expect(reports).toMatchObject([{ kind: "ingest_deferred", error: "simulated 55P03" }]);
    expect(await w.ingest()).toMatchObject({ ingested: 1, deferred: 0 });
    await delIs(messageId, { status: "pending" });
    failWith = "23514"; await h.enqueue(tenant, { contactId });
    expect(await w.ingest()).toMatchObject({ ingested: 0, invalid: 1, deferred: 0 });
    expect(await h.rows("SELECT 1 FROM outbox WHERE tenant_id=$1 AND processed_at IS NULL", [tenant])).toHaveLength(0);
    await h.credit(tenant, 50);
    const big = await h.enqueue(tenant, { contactId, body: "\u0001".repeat(20_000) });
    await h.worker().runOnce(); await delIs(big.messageId, { status: "sent" });

    const [a, b] = [await send(), await send({ phone: "+15555550150" })];
    h.provider.queue("fail", "fail"); await h.worker().runOnce();
    const fixed = `fixed-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    await h.setEmail(tenant, a.contactId, fixed); await h.setEmail(tenant, b.contactId, null);
    await step(h.worker(), 5_000);
    const sent = await delIs(a.messageId, { status: "sent", recipient_address: fixed });
    expect(h.provider.delivered.filter((i) => i.request.deliveryId === sent.id).map((i) => i.request.to)).toEqual([fixed]);
    await delIs(b.messageId, { status: "blocked", final_reason: "no_address" });

    for (const bound of [false, true]) {
      const [before, cid] = [await h.wallet(tenant), await h.contact(tenant)];
      const addr = (await h.rows<{ normalized_email: string }>(
        "SELECT normalized_email FROM crm_contacts WHERE id=$1", [cid]))[0]!.normalized_email;
      const msg = await h.enqueue(tenant, { contactId: cid, ...(bound ? { destination: addr } : {}) });
      h.provider.queue("timeout"); await h.worker().runOnce();
      if (bound) await delIs(msg.messageId, { bound_address: addr, outcome_unknown: true });
      await h.setEmail(tenant, cid, `new-${randomUUID().slice(0, 8)}@haldenrowe.example`);
      const [calls, lookups] = [h.provider.calls.length, h.provider.lookups.length];
      await step(h.worker(), 5_000);
      expect([h.provider.calls.length, h.provider.lookups.length]).toEqual([calls, lookups + 1]);
      await delIs(msg.messageId,
        { status: "blocked", final_reason: bound ? "destination_changed" : "address_changed", outcome_unknown: false });
      await walIs(before);
    }
  });

  it.each([["23505", true], ["22001", true], ["55P03", false], ["57014", false], ["40P01", false], ["40001", false], [undefined, false]])(
    "isPermanentIngestError(%s) = %s", (code, exp) => {
      expect(isPermanentIngestError(code === undefined ? new Error("reset") : Object.assign(new Error("x"), { code }))).toBe(exp);
    });
});

describe("crash and dedupe (D-3, D-7, D-8)", () => {
  it("stalled lease-lost dedupes, uncertain holds until lookup, blind settles once, and 2 workers disjoint", async () => {
    await h.credit(tenant, 1_000);
    const [before, m, first, g] = [await h.wallet(tenant), await send(), h.worker(), gate()];
    await first.ingest(); const [lease] = await first.claim(1);
    h.provider.queue({ hold: g.wait, then: "lose-reply", reached: g.reached });
    const stalled = first.step(lease!); await g.arrived;
    const mid = await delIs(m.messageId, { status: "leased", outcome_unknown: true, attempts: 1 });
    await walIs(before, 0, PRICES.email);
    h.clock.advance(60_001); const [taken] = await h.worker().claim(10);
    expect(taken!.deliveryId).toBe(mid.id);
    const resend = h.worker().step(taken!); g.release();
    expect([await resend, await stalled]).toEqual([expect.objectContaining({ outcome: "sent" }), { outcome: "lost_lease" }]);
    const d = await delIs(m.messageId, { status: "sent", attempts: 2 });
    expect([h.provider.delivered.filter((i) => i.request.deliveryId === d.id).length,
      new Set(h.provider.calls.filter((c) => c.deliveryId === d.id).map((c) => c.idempotencyKey)).size]).toEqual([1, 1]);
    await walIs(before, -PRICES.email);
    expect((await h.attempts(tenant, d.id)).map((a) => [a.outcome, a.error_code]))
      .toEqual([["uncertain", "lease_lost"], ["accepted", null]]);

    const w = h.worker();
    const u = await enqSend(w, "lose-reply");
    await delIs(u.messageId, { status: "uncertain", outcome_unknown: true }); await walIs(before, -PRICES.email, PRICES.email);
    await step(w, 1_000); await delIs(u.messageId, { status: "sent", outcome_unknown: false });
    const a = await enqSend(w, "lose-reply");
    const b = await enqSend(w, "timeout");
    const calls = h.provider.calls.length; await step(w, 86_400_000);
    expect(h.provider.calls.length).toBe(calls);
    await delIs(a.messageId, { status: "sent", outcome_unknown: false });
    await delIs(b.messageId, { status: "dead", final_reason: "dedupe_window_expired", outcome_unknown: false });
    await walIs(before, -3 * PRICES.email);

    const [blind, b2, bm] = [createFakeProvider({ clock: h.clock, lookup: false }), await h.wallet(tenant), await send()];
    const bw = h.worker({}, blind);
    blind.queue("timeout"); await bw.runOnce(); await step(bw, 86_400_000);
    const dead = await delIs(bm.messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    await walIs(b2, 0, PRICES.email);
    await bw.settleUnknown({ tenantId: tenant, deliveryId: dead.id, outcome: "not_sent" });
    await delIs(bm.messageId, { status: "dead", final_reason: "settled_not_sent", outcome_unknown: false });
    await expect(bw.settleUnknown({ tenantId: tenant, deliveryId: dead.id, outcome: "sent", providerMessageId: "x" }))
      .rejects.toMatchObject({ code: "Conflict" });
    await walIs(b2);

    const msgs = await Promise.all(Array.from({ length: 12 }, async () => (await send()).messageId));
    const [w1, w2] = [h.worker(), h.worker()];
    await w1.ingest(); const [c1, c2] = await Promise.all([w1.claim(8), w2.claim(8)]);
    const [ids1, ids2] = [c1, c2].map((cs) => cs.filter((c) => c.tenantId === tenant).map((c) => c.deliveryId));
    expect(ids1!.filter((id) => ids2!.includes(id))).toEqual([]);
    await Promise.all([...c1.map((c) => w1.step(c)), ...c2.map((c) => w2.step(c))]);
    while ((await w1.runOnce()).claimed > 0) { /* drain */ }
    for (const id of msgs) await delIs(id, { status: "sent" });
    const sentTo = h.provider.delivered.filter((i) => i.request.tenantId === tenant).map((i) => i.request.deliveryId);
    expect([new Set(sentTo).size, await h.captures(tenant)]).toEqual([sentTo.length, 15]);
  });
});
