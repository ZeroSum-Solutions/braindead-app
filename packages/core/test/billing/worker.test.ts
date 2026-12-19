// M5 billing worker (stripe.md S-4..S-7) on local Postgres; every scenario ends with wallet == ledger.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createBillingWorker, recordStripeEvent, releaseReservation, reserveFunds, type BillingWorkerConfig } from "../../src/index.js";
import { AGENCY_SESSION_SQL } from "../../src/billing/processor.js";
import { createBillingHarness, DAY, stripeId, type BillingHarness, type PaidTopUp } from "./helpers.js";

let b: BillingHarness;
const touched = new Set<string>();
beforeAll(async () => { b = await createBillingHarness(); });
afterEach(async () => { for (const tid of touched) await b.expectConsistent(tid); touched.clear(); await b.settle(); });
afterAll(async () => { await b?.close(); });

const tenant = async () => { const id = await b.tenant(); touched.add(id); return id; };
const pending = async (tid: string, amount: number): Promise<PaidTopUp> => {
  const { topup, sessionId } = await b.startTopUp(tid, amount);
  return { tenantId: tid, id: topup.id, amount, sessionId, paymentIntent: stripeId("pi"), chargeId: stripeId("ch") };
};
const ghost = (amount = 50_000): PaidTopUp => ({
  tenantId: randomUUID(), id: randomUUID(), amount, sessionId: stripeId("cs"), paymentIntent: stripeId("pi"), chargeId: stripeId("ch"),
});
const sEv = (type: string, t: PaidTopUp, over: Partial<Parameters<BillingHarness["checkoutSession"]>[0]> = {}) =>
  b.event(type, b.checkoutSession({ tenantId: t.tenantId, topupId: t.id, sessionId: t.sessionId,
    amount: t.amount, paymentIntent: t.paymentIntent, ...over }));
const rEv = (t: PaidTopUp, total: number, extra: Record<string, unknown> = {}) =>
  b.event("charge.refunded", { ...b.charge(t, total), ...extra });
const dEv = (t: PaidTopUp, dp = stripeId("dp"), amt = t.amount, status = "needs_response", type = "charge.dispute.funds_withdrawn") =>
  b.event(type, b.dispute(t, dp, amt, status));
const send = async (p: ReturnType<BillingHarness["event"]>) => { expect(await b.deliver(p)).toEqual({ stored: true }); return p.id; };
const out = async (id: string) => (await b.eventRow(id)).outcome as string | null;
const run = (cfg?: BillingWorkerConfig) => b.worker(cfg).runOnce();
const batch = async (evs: Array<ReturnType<BillingHarness["event"]>>, cfg?: BillingWorkerConfig) => {
  const ids: string[] = []; for (const e of evs) ids.push(await send(e));
  await run(cfg); return Promise.all(ids.map(out));
};
const wIs = async (tid: string, balance: number, reserved = 0, owed = 0) =>
  expect(await b.wallet(tid)).toEqual({ balance, reserved, owed });
const keys = (tid: string) => b.h.rows<{ idempotency_key: string; amount: string }>(
  "SELECT idempotency_key, amount FROM wallet_ledger WHERE tenant_id=$1 AND kind='credit' ORDER BY created_at, idempotency_key", [tid]);
const hold = (tid: string, did: string, amount: number) =>
  b.h.service((tx) => reserveFunds(tx, { tenantId: tid, deliveryId: did, reservationId: randomUUID(), amount, now: b.now() }));
const rel = (tid: string, reservationId: string) =>
  b.h.service((tx) => releaseReservation(tx, { tenantId: tid, reservationId, now: b.now() }));
const owing = async (amt = 1_000, heldAmt = 700, dp?: string) => {
  const tid = await tenant(), t = await b.paidTopUp(tid, amt), [d0, d1] = await b.deliveryIds(tid, 2);
  const res = await hold(tid, d0!, heldAmt);
  await send(dp ? dEv(t, dp, amt) : rEv(t, amt)); await run();
  return { tid, t, resId: res!.id, spare: d1! };
};

describe("credits, mismatches, isolation, and lifecycle (S-5)", () => {
  it("credits once on completed; replays, async_payment_succeeded, and mismatches do not double-credit", async () => {
    const tid = await tenant(), t = await pending(tid, 2_000), done = sEv("checkout.session.completed", t);
    const first = await send(done), paidAt = b.now();
    expect(await run()).toMatchObject({ outcomes: { credited: 1 } });
    expect([await out(first), await b.topupRow(tid, t.id)]).toEqual(["credited", expect.objectContaining(
      { status: "paid", stripe_checkout_session_id: t.sessionId, stripe_payment_intent_id: t.paymentIntent, paid_at: paidAt })]);
    await wIs(tid, 2_000); b.adv(1_000);
    expect(await b.deliver(done)).toEqual({ stored: false });
    expect(await batch([sEv("checkout.session.async_payment_succeeded", t), sEv("checkout.session.completed", t)]))
      .toEqual(["already_credited", "already_credited"]);
    expect(await keys(tid)).toEqual([{ idempotency_key: `stripe:topup:${t.id}`, amount: "2000" }]);
    expect(await (await b.session(tid)).getWallet()).toMatchObject({ balance: 2_000, available: 2_000 });
    expect((await b.topupRow(tid, t.id)).paid_at).toEqual(paidAt);

    const short = await pending(tid, 1_000), eur = await pending(tid, 1_000);
    expect(await batch([sEv("checkout.session.completed", short, { amount: 999 }),
      sEv("checkout.session.completed", eur, { currency: "eur" })])).toEqual(["mismatch", "mismatch"]);
    expect(await b.topupRow(tid, short.id))
      .toMatchObject({ status: "mismatch", paid_at: null, stripe_payment_intent_id: short.paymentIntent });
    expect(await batch([sEv("checkout.session.async_payment_succeeded", short), rEv(short, 1_000)])).toEqual(["ignored", "ignored"]);
    await wIs(tid, 2_000);
  });

  it("rejects cross-tenant metadata, wrong mode, and mismatched session IDs as not_ours", async () => {
    const tA = await tenant(), tB = await tenant(), a = await pending(tA, 1_200), o = await pending(tB, 1_200);
    expect(await batch([
      sEv("checkout.session.completed", { ...a, tenantId: tB }), sEv("checkout.session.completed", { ...o, tenantId: tA }),
      b.event("checkout.session.completed", { ...b.checkoutSession({ ...a, topupId: a.id }), metadata: {} }),
      b.event("checkout.session.completed", { ...b.checkoutSession({ ...a, topupId: a.id }),
        metadata: { zs_tenant: "not-a-uuid", zs_topup: a.id } }),
      sEv("checkout.session.completed", a, { tenantId: tA, topupId: randomUUID() }),
      b.event("checkout.session.completed", { ...b.checkoutSession({ ...a, topupId: a.id }), mode: "subscription" }),
    ])).toEqual(Array(6).fill("not_ours"));
    await send(sEv("checkout.session.completed", a)); await run();
    const lapsed = await pending(tA, 800);
    await send(sEv("checkout.session.expired", lapsed, { paymentStatus: "unpaid", paymentIntent: null, status: "expired" })); await run();
    expect(await batch([sEv("checkout.session.completed", { ...a, sessionId: stripeId("cs"), paymentIntent: stripeId("pi") }),
      sEv("checkout.session.completed", { ...lapsed, sessionId: stripeId("cs") })])).toEqual(["not_ours", "not_ours"]);
    await wIs(tA, 1_200); await wIs(tB, 0);
    expect((await b.topupRow(tA, lapsed.id)).status).toBe("expired");
  });

  it("handles unpaid/async/failed/expired lifecycle, immutable paid row, and unknown events", async () => {
    const tid = await tenant(), u = await pending(tid, 3_000), f = await pending(tid, 1_000), e = await pending(tid, 1_000);
    expect([await batch([sEv("checkout.session.completed", u, { paymentStatus: "unpaid" })]), (await b.topupRow(tid, u.id)).status])
      .toEqual([["ignored"], "pending"]);
    b.adv(3 * 3_600_000);
    expect(await batch([sEv("checkout.session.async_payment_succeeded", u),
      sEv("checkout.session.completed", f, { paymentStatus: "unpaid" }),
      sEv("checkout.session.async_payment_failed", f, { paymentStatus: "unpaid" }),
      sEv("checkout.session.expired", e, { paymentStatus: "unpaid", paymentIntent: null, status: "expired" })]))
      .toEqual(["credited", "ignored", "failed", "expired"]);
    expect(await batch([sEv("checkout.session.async_payment_succeeded", f), sEv("checkout.session.completed", e),
      sEv("checkout.session.expired", f)])).toEqual(["ignored", "ignored", "ignored"]);
    const paidRow = await b.topupRow(tid, u.id); b.adv(60_000);
    expect(await batch([sEv("checkout.session.async_payment_failed", u), sEv("checkout.session.expired", u),
      sEv("checkout.session.completed", u, { amount: 1 }), sEv("checkout.session.completed", u, { currency: "eur" }),
      sEv("checkout.session.completed", u, { paymentStatus: "unpaid" })]))
      .toEqual(["ignored", "ignored", "already_credited", "already_credited", "ignored"]);
    expect([await b.topupRow(tid, u.id), await b.wallet(tid)]).toEqual([paidRow, { balance: 3_000, reserved: 0, owed: 0 }]);
    const unk = await send(b.event("customer.created", { id: stripeId("cus"), object: "customer" })); await run();
    expect(await b.eventRow(unk)).toMatchObject({ outcome: "ignored", attempts: 1 });
  });
});

describe("out of order and agency payments (S-4, D8, SS-020)", () => {
  const agSess = (g: PaidTopUp, extra: Record<string, unknown> = {}, metadata: Record<string, string> = { zs_agency: "1" }) =>
    b.event("checkout.session.completed", { ...b.checkoutSession({ ...g, topupId: g.id }), client_reference_id: null, metadata, ...extra });
  const wait = async (id: string) => expect(await b.eventRow(id), id).toMatchObject({ attempts: 1, processed_at: null, outcome: null });
  const cfg = { backoffBaseMs: 30_000, backoffMaxMs: 3_600_000, maxAttempts: 12 };

  it("backs off early refunds, applies once due, and orphans unknown events after maxAttempts", async () => {
    const tid = await tenant(), t = await pending(tid, 2_000), rf = await send(rEv(t, 500)), p1 = b.now().getTime();
    await run(cfg); expect((await b.eventRow(rf)).next_attempt_at.getTime()).toBe(p1 + 30_000);
    b.adv(30_000); await run(cfg); expect((await b.eventRow(rf)).next_attempt_at.getTime()).toBe(p1 + 90_000);
    b.adv(1_000); await send(sEv("checkout.session.completed", t)); await run(cfg);
    expect(await b.eventRow(rf)).toMatchObject({ attempts: 2, processed_at: null }); await wIs(tid, 2_000);
    b.adv(58_999); await run(cfg); expect((await b.eventRow(rf)).processed_at).toBeNull();
    b.adv(1); await run(cfg);
    expect(await b.eventRow(rf)).toMatchObject({ attempts: 3, outcome: "refund_debited" }); await wIs(tid, 1_500);

    const oCfg = { maxAttempts: 3, backoffBaseMs: 1_000, backoffMaxMs: 1_500 }, g = ghost(700);
    const ids = [await send(rEv(g, 700)), await send(dEv(g, stripeId("dp"), 700, "lost"))];
    await run(oCfg); const t0 = b.now().getTime();
    b.adv(1_000); await run(oCfg); expect((await b.eventRow(ids[0]!)).next_attempt_at.getTime()).toBe(t0 + 2_500);
    b.adv(1_499); await run(oCfg); expect((await b.eventRow(ids[0]!)).attempts).toBe(2);
    b.adv(1); await run(oCfg);
    for (const id of ids) expect(await b.eventRow(id)).toMatchObject({ attempts: 3, outcome: "orphaned", processed_at: b.now() });
    b.adv(3_600_000); expect((await run(oCfg)).claimed).toBe(0);
  });

  it("handles agency not_ours, wait exclusions, dual-tag precedence, late session, index bound, and livemode", async () => {
    const tid = await tenant(); await b.paidTopUp(tid, 1_000);
    const g1 = ghost(), g2 = ghost(), stored = ghost(), plain = ghost();
    expect(await batch([rEv(g1, 50_000, { metadata: { zs_agency: "1" } }), agSess(g2), agSess(stored), agSess(plain, {}, { note: "x" })]))
      .toEqual(["not_ours", "not_ours", "not_ours", "not_ours"]);
    b.adv(1_000);
    const nos = [await send(rEv(g2, 50_000)), await send(dEv(g2)),
      await send(dEv(g2, stripeId("dp"), 50_000, "won", "charge.dispute.funds_reinstated"))];
    const waits = [await send(rEv(g1, 50_000)), await send(rEv(ghost(), 50_000, { metadata: { zs_agency: "0" } })),
      await send(rEv(ghost(), 50_000, { metadata: { zs_agency: 1 } })), await send(rEv(stored, 50_000, { metadata: { zs_agency: "0" } })),
      await send(rEv(stored, 50_000, { metadata: { zs_agency: 1 } })),
      await send(rEv(ghost(), 50_000, { payment_intent: "pi bad id", metadata: { zs_agency: "1" } })),
      await send(dEv(g1)), await send(dEv(plain))];
    await run();
    for (const id of nos) expect(await b.eventRow(id)).toMatchObject({ attempts: 1, outcome: "not_ours" });
    for (const id of waits) await wait(id);
    await wIs(tid, 1_000);

    const t1 = await tenant(), p1 = await pending(t1, 2_000), t2 = await tenant(), p2 = await pending(t2, 2_000), gDual = ghost();
    const dr = await send(rEv(p1, 500, { metadata: { zs_agency: "1", zs_tenant: t1, zs_topup: p1.id } }));
    const dd = await send(dEv(p2, stripeId("dp"), 700));
    await send(agSess(gDual, {}, { zs_agency: "1", zs_tenant: randomUUID(), zs_topup: randomUUID() }));
    const gLate = ghost(), gExp = ghost(), huge = { ...ghost(), paymentIntent: `pi_${"a".repeat(20_000)}` };
    const live = ghost(), sub = ghost(), nolive = ghost(), dLate = await send(dEv(gLate));
    await run(cfg); for (const id of [dr, dd, dLate]) await wait(id);
    b.adv(1_000);
    await send(sEv("checkout.session.completed", p1));
    await send(b.event("checkout.session.completed", { ...b.checkoutSession({ tenantId: t2, topupId: p2.id,
      sessionId: p2.sessionId, amount: p2.amount, paymentIntent: p2.paymentIntent }),
    metadata: { zs_tenant: t2, zs_topup: p2.id, zs_agency: "1" } }));
    for (const e of [agSess(gLate), agSess(gExp, { payment_intent: { id: gExp.paymentIntent, object: "payment_intent" } }),
      agSess(huge), { ...agSess(live), livemode: true }, agSess(sub, { mode: "subscription" }), agSess(nolive)]) await send(e);
    const dDual = await send(dEv(gDual)); await run(cfg); await wait(dDual);
    b.adv(30_000);
    const dExp = await send(dEv(gExp)), bad = [await send(dEv(live)), await send(dEv(sub))];
    const noFlag = dEv(nolive), { livemode: _, ...payload } = noFlag;
    expect(await recordStripeEvent(b.h.database.db, { event: noFlag, payload, now: b.now() })).toEqual({ stored: true });
    bad.push(noFlag.id); await run(cfg);
    expect([await out(dr), await out(dd), await out(dLate), await out(dExp)])
      .toEqual(["refund_debited", "dispute_debited", "not_ours", "not_ours"]);
    for (const id of bad) await wait(id);
    await wIs(t1, 1_500); await wIs(t2, 1_300);

    const plan = await b.h.service(async (tx) => {
      await tx.query("SET LOCAL enable_seqscan=off");
      return (await tx.query<Record<string, string>>(`EXPLAIN ${AGENCY_SESSION_SQL}`, [gExp.paymentIntent, false]))
        .rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("stripe_events_agency_intent");
    expect(await b.h.service(async (tx) => (await tx.query(AGENCY_SESSION_SQL, [gExp.paymentIntent, false])).rowCount)).toBe(1);
    expect(await b.h.service(async (tx) => (await tx.query(AGENCY_SESSION_SQL, [huge.paymentIntent, false])).rowCount)).toBe(0);
  });
});

describe("refunds, disputes, never-negative, tenancy, and concurrency (S-6)", () => {
  it("tracks running refund totals, duplicate refunds/disputes, and early reinstatement", async () => {
    const tid = await tenant(), t = await b.paidTopUp(tid, 2_000);
    const step = async (n: number) => { const id = await send(rEv(t, n)); await run(); b.adv(1_000); return out(id); };
    expect([await step(300), await step(800), await step(300), await step(800), await step(5_000), await step(5_000), await step(2_000)])
      .toEqual(["refund_debited", "refund_debited", "refund_seen", "refund_seen", "refund_debited", "refund_seen", "refund_seen"]);
    expect([await b.topupRow(tid, t.id), await b.billingEvents(tid)]).toMatchObject([{ refunded: "2000", status: "paid" }, [
      { kind: "refund", reference: `${t.chargeId}:300`, amount: 300, applied: 300 },
      { kind: "refund", reference: `${t.chargeId}:800`, amount: 500, applied: 500 },
      { kind: "refund", reference: `${t.chargeId}:2000`, amount: 1_200, applied: 1_200 }]]);
    const t2 = await b.paidTopUp(tid, 1_000);
    expect((await batch([rEv(t2, 400), rEv(t2, 400)])).sort()).toEqual(["refund_debited", "refund_seen"]);
    await wIs(tid, 600);

    const dTid = await tenant(), dt = await b.paidTopUp(dTid, 2_500), dp = stripeId("dp");
    expect((await batch([dEv(dt, dp, 2_500), dEv(dt, dp, 2_500, "under_review")])).sort())
      .toEqual(["dispute_debited", "dispute_seen"]);
    b.adv(7 * DAY);
    expect((await batch([dEv(dt, dp, 2_500, "won", "charge.dispute.funds_reinstated"),
      dEv(dt, dp, 2_500, "won", "charge.dispute.funds_reinstated")])).sort()).toEqual(["dispute_reinstated", "dispute_seen"]);
    await wIs(dTid, 2_500);

    const eTid = await tenant(), et = await b.paidTopUp(eTid, 1_000), edp = stripeId("dp"), cfg = { backoffBaseMs: 10_000 };
    const early = await send(dEv(et, edp, 600, "won", "charge.dispute.funds_reinstated")); b.adv(1);
    const lateW = await send(dEv(et, edp, 600, "under_review")); await run(cfg);
    expect([await b.eventRow(early), await out(lateW)]).toMatchObject([{ attempts: 1, processed_at: null }, "dispute_debited"]);
    b.adv(10_000); await run(cfg);
    expect(await b.eventRow(early)).toMatchObject({ attempts: 2, outcome: "dispute_reinstated" }); await wIs(eTid, 1_000);
  });

  it("records owed, blocks reserves, auto-repays on release/top-up/reinstatement, and isolates tenants", async () => {
    const o1 = await owing(1_000, 700);
    await wIs(o1.tid, 700, 700, 700); await rel(o1.tid, o1.resId);
    expect(await hold(o1.tid, o1.spare, 1)).toBeNull(); b.adv(1_000); await run(); await wIs(o1.tid, 0);
    expect(await b.h.rows("SELECT amount, note FROM wallet_ledger WHERE tenant_id=$1 AND note='repay owed'", [o1.tid]))
      .toEqual([{ amount: "-700", note: "repay owed" }]);

    const o2 = await owing(500, 400, stripeId("dp")); await wIs(o2.tid, 400, 400, 400);
    b.adv(60_000); await b.paidTopUp(o2.tid, 600); await wIs(o2.tid, 600, 400, 0);
    expect(await hold(o2.tid, o2.spare, 200)).not.toBeNull();

    const dp3 = stripeId("dp"), o3 = await owing(1_000, 800, dp3); b.adv(60_000);
    await send(dEv(o3.t, dp3, 1_000, "won", "charge.dispute.funds_reinstated")); await run(); await wIs(o3.tid, 1_000, 800, 0);
    expect(await b.billingEvents(o3.tid)).toEqual([
      { kind: "dispute_withdrawn", reference: dp3, amount: 1_000, applied: 200 },
      { kind: "dispute_reinstated", reference: dp3, amount: 1_000, applied: 1_000 }]);

    const o4 = await owing(2_000, 2_000); await b.paidTopUp(o4.tid, 500); await wIs(o4.tid, 2_000, 2_000, 1_500);
    expect(await b.billingEvents(o4.tid)).toEqual([{ kind: "refund", reference: `${o4.t.chargeId}:2000`, amount: 2_000, applied: 0 }]);
    const tB = await tenant(), pB = await b.paidTopUp(tB, 900), sumB = await b.ledgerSum(tB);
    expect([await b.wallet(tB), await b.ledgerSum(tB), await b.billingEvents(tB), (await b.topupRow(tB, pB.id)).refunded])
      .toEqual([{ balance: 900, reserved: 0, owed: 0 }, sumB, [], "0"]);
  });

  it("claims once in parallel, skips locked wallet during repay, and stops both loops at deadline", async () => {
    const tid = await tenant(), evs: string[] = []; let total = 0;
    for (let i = 0; i < 6; i += 1) {
      const t = await pending(tid, 1_000 + i * 100); total += t.amount;
      evs.push(await send(sEv("checkout.session.completed", t)), await send(sEv("checkout.session.async_payment_succeeded", t)));
    }
    expect((await Promise.all([run(), run(), run()])).reduce((s, p) => s + p.claimed, 0)).toBe(evs.length);
    const rows = await b.h.rows<{ attempts: number; outcome: string }>(
      "SELECT attempts, outcome FROM stripe_events WHERE id=ANY($1)", [evs]);
    expect([rows.every((r) => r.attempts === 1), rows.filter((r) => r.outcome === "credited").length,
      rows.filter((r) => r.outcome === "already_credited").length]).toEqual([true, 6, 6]);
    await wIs(tid, total);

    const t2 = await tenant(), p2 = await b.paidTopUp(t2, 3_000), dp = stripeId("dp");
    for (const n of [500, 500, 1_000, 1_000]) await send(rEv(p2, n));
    for (let i = 0; i < 3; i += 1) await send(dEv(p2, dp, 1_500));
    await Promise.all([b.worker().runOnce(5), b.worker().runOnce(5), b.worker().runOnce(5)]);
    await run(); await wIs(t2, 500);
    const rec = await b.billingEvents(t2);
    expect([rec.filter((r) => r.kind === "refund").reduce((s, r) => s + r.amount, 0), rec.filter((r) => r.kind === "dispute_withdrawn")])
      .toEqual([1_000, [{ kind: "dispute_withdrawn", reference: dp, amount: 1_500, applied: 1_500 }]]);

    const [lw, fw] = [await owing(), await owing()]; await rel(lw.tid, lw.resId); await rel(fw.tid, fw.resId);
    const payer = await tenant(), cId = await send(sEv("checkout.session.completed", await pending(payer, 900)));
    let release!: () => void, holding!: () => void;
    const held = new Promise<void>((r) => { holding = r; });
    const holder = b.h.service(async (tx) => {
      await tx.query("SELECT 1 FROM wallets WHERE tenant_id=$1 FOR UPDATE", [lw.tid]);
      holding(); await new Promise<void>((r) => { release = r; });
    });
    await held; b.adv(1_000); await run(); release(); await holder;
    expect(await out(cId)).toBe("credited");
    await wIs(payer, 900); await wIs(fw.tid, 0); await wIs(lw.tid, 700, 0, 700);
    await run(); await wIs(lw.tid, 0);

    const slow = (report: NonNullable<Parameters<typeof createBillingWorker>[0]["report"]>) => createBillingWorker({
      service: b.h.service, clock: b.h.clock, generateId: randomUUID, report }).runOnce(50, { deadline: b.plus(10_000) });
    const ws = [await owing(), await owing(), await owing(), await owing()];
    for (const w of ws) await rel(w.tid, w.resId);
    const mine = new Set<string>(ws.map((w) => w.tid));
    await slow((e) => { if (e.type === "wallet.repay" && mine.has(e.eventId.slice(6))) b.adv(4_000); });
    const st = await Promise.all(ws.map((w) => b.wallet(w.tid)));
    expect([st.filter((s) => s.owed === 0).length, st.filter((s) => s.owed === 700)])
      .toEqual([3, [{ balance: 700, reserved: 0, owed: 700 }]]);
    await run();
    expect(await Promise.all(ws.map((w) => b.wallet(w.tid)))).toEqual(ws.map(() => ({ balance: 0, reserved: 0, owed: 0 })));
    const dT = await tenant(), dEvs: string[] = [];
    for (let i = 0; i < 4; i += 1) dEvs.push(await send(sEv("checkout.session.completed", await pending(dT, 1_000 + i * 100))));
    expect(await b.worker().runOnce(50, { deadline: b.now() })).toEqual({ claimed: 0, outcomes: {} });
    const res = await slow(() => b.adv(4_000));
    expect([res, (await Promise.all(dEvs.map(out))).filter((v) => v === "credited").length, await run()])
      .toEqual([{ claimed: 3, outcomes: { credited: 3 } }, 3, { claimed: 1, outcomes: { credited: 1 } }]);
  });
});
