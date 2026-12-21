// M5 top-ups through the session (stripe.md S-1, S-2), webhook intake (S-3) and billing-table tenancy (S-7).
import { randomUUID } from "node:crypto";
import type { Transaction } from "@zs/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WALLET_TOPUP_CREATE_ACTION } from "@zs/contracts";
import {
  CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS, createSession, createStripeClient, directDispatch, memberAuthorize,
  StripeRequestFailed, type StripeConfig,
} from "../../src/index.js";
import { startFakeStripe } from "./fake-stripe.js";
import { conflict, createBillingHarness, expectDenied, stripeId, type BillingHarness } from "./helpers.js";

let b: BillingHarness;
beforeAll(async () => { b = await createBillingHarness(); });
afterEach(async () => { await b.settle(); b.stripe.calls.length = 0; });
afterAll(async () => { await b?.close(); });

const topupCount = async (tid: string) => (await b.h.rows("SELECT 1 FROM wallet_topups WHERE tenant_id=$1", [tid])).length;
const busySession = async (tid: string) => createSession({ ...b.deps(), billing: { stripe: {
  ...b.stripe.client, createCheckoutSession: () => Promise.reject(new StripeRequestFailed("stripe_503", true)),
} } }, { tenantId: tid, actorId: await b.owner(tid) });
const sessionWith = async (tid: string, change: { currency?: string; minTopUp?: number; maxTopUp?: number }) =>
  createSession({ ...b.deps(), billing: { stripe: { ...b.stripe.client, config: { ...b.stripe.client.config, ...change } } } },
    { tenantId: tid, actorId: await b.owner(tid) });

describe("starting a top-up (S-1, S-2)", () => {
  it("records a pending top-up, replays, rejects invalid amounts/auth/config, and enforces retry/expiry", async () => {
    const tid = await b.tenant(), at = b.now(), s = await b.session(tid);
    const res = await s.createTopUp({ amount: 2_500 }, "owner-topup-1");
    expect(res).toEqual({
      topup: { id: expect.any(String), amount: 2_500, currency: "usd", status: "pending", refunded: 0,
        createdAt: at.toISOString(), paidAt: null },
      checkoutUrl: expect.stringMatching(/^https:\/\/checkout\.stripe\.test\//),
    });
    const { successUrl, cancelUrl, productName, minTopUp, maxTopUp } = b.stripe.client.config;
    expect(b.stripe.calls).toEqual([{ tenantId: tid, topupId: res.topup.id, amount: 2_500, currency: "usd",
      successUrl, cancelUrl, productName, expiresAt: Math.floor((at.getTime() + CHECKOUT_LIFETIME_MS) / 1000) }]);
    expect(await b.topupRow(tid, res.topup.id)).toMatchObject({
      status: "pending", amount: "2500", refunded: "0", paid_at: null, stripe_checkout_session_id: null,
      checkout_success_url: successUrl, checkout_cancel_url: cancelUrl, checkout_product_name: productName, checkout_url: res.checkoutUrl,
    });
    expect([await s.listTopUps(), await b.wallet(tid)]).toEqual([{ items: [res.topup] }, { balance: 0, reserved: 0, owed: 0 }]);

    b.adv(60_000);
    expect(await s.createTopUp({ amount: 2_500 }, "owner-topup-1")).toEqual(res);
    expect(b.stripe.calls).toHaveLength(1);
    expect((await s.createTopUp({ amount: 1_000 }, "owner-topup-other")).topup.id).not.toBe(res.topup.id);
    b.stripe.calls.length = 0;
    for (const amount of [minTopUp - 1, maxTopUp + 1, 0, -5, 12.5])
      await expect(s.createTopUp({ amount }, `bad-${randomUUID()}`), String(amount)).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(s.createTopUp({ amount: 1_000, extra: true }, randomUUID())).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(b.stripe.calls).toEqual([]);
    await s.createTopUp({ amount: minTopUp }, randomUUID());
    await s.createTopUp({ amount: maxTopUp }, randomUUID());
    expect(await topupCount(tid)).toBe(4);
    await expect((await b.session(tid, { billing: false })).createTopUp({ amount: 1_000 }, randomUUID()))
      .rejects.toMatchObject({ code: "NotFound" });
    const staff = await b.session(tid, { role: "staff" });
    await expect(staff.createTopUp({ amount: 1_000 }, randomUUID())).rejects.toMatchObject({ code: "TenantDenied" });
    await expect(staff.listTopUps()).rejects.toMatchObject({ code: "TenantDenied" });

    b.stripe.calls.length = 0;
    await expect((await busySession(tid)).createTopUp({ amount: 1_500 }, "late-retry")).rejects.toMatchObject({ code: "stripe_503" });
    b.adv(CHECKOUT_RETRY_LIMIT_MS);
    const paid = await s.createTopUp({ amount: 1_500 }, "late-retry");
    expect(b.stripe.calls).toHaveLength(1);
    b.adv(1);
    await expect(s.createTopUp({ amount: 1_500 }, "late-retry")).rejects.toMatchObject(conflict("topup_closed"));
    expect([b.stripe.calls.length, (await b.topupRow(tid, paid.topup.id)).checkout_url]).toEqual([1, paid.checkoutUrl]);
    const { topup } = await s.createTopUp({ amount: 900 }, "closed-retry");
    await b.deliver(b.event("checkout.session.expired", b.checkoutSession({ tenantId: tid, topupId: topup.id,
      sessionId: b.stripe.sessionFor(topup.id), amount: 900, paymentIntent: null, paymentStatus: "unpaid", status: "expired" })));
    await b.worker().runOnce();
    b.stripe.calls.length = 0;
    await expect(s.createTopUp({ amount: 900 }, "closed-retry")).rejects.toMatchObject(conflict("topup_closed"));
    expect(b.stripe.calls).toEqual([]);
  });
});

describe("webhook intake, server terms, and tenancy (S-1, S-3, S-7)", () => {
  it("stores once, ignores redelivery, and restricts runtime to platform-only fresh inserts", async () => {
    const ev = b.event("checkout.session.completed", { id: stripeId("cs"), object: "checkout.session", mode: "payment" });
    expect(await b.deliver(ev)).toEqual({ stored: true });
    b.adv(5_000);
    expect(await b.deliver({ ...ev, pending_webhooks: 2 })).toEqual({ stored: false });
    const rows = await b.h.rows(
      "SELECT id, type, payload, attempts, processed_at, outcome, received_at FROM stripe_events WHERE id=$1", [ev.id]);
    expect(rows).toMatchObject([{ id: ev.id, type: ev.type, payload: ev, attempts: 0, processed_at: null, outcome: null }]);
    expect(rows[0]!.received_at.getTime()).toBe(b.now().getTime() - 5_000);
    const ref = b.event("charge.refunded", { id: stripeId("ch"), object: "charge" });
    await b.deliver(ref);
    const db = b.h.database.db, denied: Array<[string, unknown[]]> = [
      ["SELECT id FROM stripe_events", []], ["DELETE FROM stripe_events WHERE id=$1", [ref.id]],
      ["UPDATE stripe_events SET outcome='ignored', processed_at=now() WHERE id=$1", [ref.id]],
      ["UPDATE stripe_events SET next_attempt_at=now()", []],
      ["INSERT INTO stripe_events (id,type,payload,received_at,next_attempt_at,processed_at,outcome) "
        + "VALUES ($1,'x','{}',now(),now(),now(),'credited')", [stripeId("evt")]],
      ["INSERT INTO stripe_events (id,type,payload,received_at,next_attempt_at,attempts) "
        + "VALUES ($1,'x','{}',now(),now(),5)", [stripeId("evt")]],
    ];
    for (const run of [(w: (tx: Transaction) => Promise<unknown>) => db.platform!(w),
      (w: (tx: Transaction) => Promise<unknown>) => db.tenant(b.h.fixture.a.tenantId, w)])
      await expectDenied((sql, args) => run((tx) => tx.query(sql, args)), denied);
    expect(await b.eventRow(ref.id)).toMatchObject({ attempts: 0, processed_at: null, outcome: null });
    const forged = b.event("checkout.session.completed", { id: stripeId("cs"), object: "checkout.session", mode: "payment" });
    const ins = (tx: Transaction) => tx.query(
      "INSERT INTO stripe_events (id,type,payload,received_at,next_attempt_at) VALUES ($1,$2,$3::jsonb,now(),now())",
      [forged.id, forged.type, JSON.stringify(forged)]);
    await expect(db.tenant(b.h.fixture.a.tenantId, ins)).rejects.toMatchObject({ code: "42501" });
    expect(await b.h.rows("SELECT id FROM stripe_events WHERE id=$1", [forged.id])).toEqual([]);
    await db.platform!(ins);
    expect(await b.h.rows("SELECT id FROM stripe_events WHERE id=$1", [forged.id])).toHaveLength(1);
  });

  it("replays stored terms, falls back on null snapshot, checks wallet_currency, and blocks direct dispatch", async () => {
    const tid = await b.tenant(), key = `topup-${randomUUID()}`;
    const first = await (await b.session(tid)).createTopUp({ amount: 1_000 }, key);
    expect(await (await sessionWith(tid, { minTopUp: 2_000, maxTopUp: 9_000 })).createTopUp({ amount: 1_000 }, key)).toEqual(first);
    await expect((await sessionWith(tid, { minTopUp: 2_000 })).createTopUp({ amount: 1_000 }, `topup-${randomUUID()}`))
      .rejects.toMatchObject({ code: "ValidationFailed" });
    const sk = ["sk", "test", randomUUID().replaceAll("-", "")].join("_");
    const fake = await startFakeStripe({ secretKey: sk, clock: b.h.clock });
    try {
      const ft = await b.tenant(), aid = await b.owner(ft), fk = `topup-${randomUUID()}`;
      const make = (over: Partial<StripeConfig>) => createSession({ ...b.deps(), billing: { stripe: createStripeClient({
        config: { secretKey: sk, baseUrl: fake.url, successUrl: "https://app.haldenrowe.example/wallet/paid",
          cancelUrl: "https://app.haldenrowe.example/wallet", ...over },
      }) } }, { tenantId: ft, actorId: aid });
      fake.queue("lose-reply");
      await expect(make({}).createTopUp({ amount: 1_000 }, fk)).rejects.toMatchObject({ code: "stripe_network", retry: true });
      const ch = make({ successUrl: "https://app.haldenrowe.example/new/paid",
        cancelUrl: "https://app.haldenrowe.example/new", productName: "Credit" });
      const retried = await ch.createTopUp({ amount: 1_000 }, fk);
      expect([fake.sessions.length, retried.checkoutUrl]).toEqual([1, fake.sessions[0]!.url]);
      expect(fake.received.map((r) => r.raw)).toEqual([fake.received[0]!.raw, fake.received[0]!.raw]);
      expect(fake.received[0]!.form).toMatchObject({ success_url: "https://app.haldenrowe.example/wallet/paid",
        cancel_url: "https://app.haldenrowe.example/wallet", "line_items[0][price_data][product_data][name]": "Message credit" });
      expect([await ch.createTopUp({ amount: 1_000 }, fk), fake.received.length]).toEqual([retried, 2]);
    } finally { await fake.close(); }
    await b.h.database.pool.query("UPDATE wallet_topups SET checkout_success_url=NULL, checkout_cancel_url=NULL, "
      + "checkout_product_name=NULL, checkout_url=NULL WHERE tenant_id=$1 AND id=$2", [tid, first.topup.id]);
    b.stripe.calls.length = 0;
    const successUrl = "https://app.haldenrowe.example/now/paid";
    const again = await createSession({ ...b.deps(), billing: { stripe: { ...b.stripe.client,
      config: { ...b.stripe.client.config, successUrl } } } }, { tenantId: tid, actorId: await b.owner(tid) })
      .createTopUp({ amount: 1_000 }, key);
    expect(b.stripe.calls).toEqual([expect.objectContaining({
      topupId: first.topup.id, successUrl, cancelUrl: b.stripe.client.config.cancelUrl })]);
    expect((await b.topupRow(tid, first.topup.id)).checkout_url).toBe(again.checkoutUrl);

    await b.paidTopUp(tid, 1_000); b.stripe.calls.length = 0;
    await expect((await sessionWith(tid, { currency: "eur" })).createTopUp({ amount: 1_000 }, `topup-${randomUUID()}`))
      .rejects.toMatchObject(conflict("wallet_currency"));
    expect(b.stripe.calls).toEqual([]);
    const fresh = await b.tenant();
    expect((await (await sessionWith(fresh, { currency: "eur" })).createTopUp({ amount: 1_000 }, `topup-${randomUUID()}`)).topup.currency)
      .toBe("eur");
    const race = await b.tenant(), rk = `topup-${randomUUID()}`;
    await expect((await busySession(race)).createTopUp({ amount: 1_000 }, rk)).rejects.toBeTruthy();
    await b.svc("INSERT INTO wallets (tenant_id, currency, updated_at) VALUES ($1,'eur',now())", [race]);
    b.stripe.calls.length = 0;
    await expect((await b.session(race)).createTopUp({ amount: 1_000 }, rk)).rejects.toMatchObject(conflict("wallet_currency"));
    expect(b.stripe.calls).toEqual([]);

    const dTid = await b.tenant(), aid = await b.owner(dTid), topupId = randomUUID();
    const run = directDispatch(b.deps(), dTid, aid, memberAuthorize(dTid, aid));
    const base = { actionType: WALLET_TOPUP_CREATE_ACTION, target: { tenantId: dTid, type: "wallet_topup", id: topupId },
      approvalReference: { tenantId: dTid, id: randomUUID() } };
    await expect(run({ ...base, payload: { topupId, amount: 1_000 }, idempotencyKey: `topup-${randomUUID()}` }))
      .rejects.toMatchObject({ code: "NotFound" });
    await expect(run({ ...base, payload: { topupId, amount: 1_000, currency: "usd", minAmount: 1, maxAmount: 1e8 },
      idempotencyKey: `topup-${randomUUID()}` })).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(await topupCount(dTid)).toBe(0);
  });

  it("isolates tenant A from B and blocks runtime writes to money columns", async () => {
    const { a, b: o } = b.h.fixture;
    await b.owner(a.tenantId);
    const paid = await b.paidTopUp(a.tenantId, 3_000);
    await b.deliver(b.event("charge.refunded", b.charge(paid, 1_000)));
    await b.worker().runOnce();
    const pending = (await b.startTopUp(a.tenantId, 700)).topup;
    const rd = (tid: string, sql: string, args: unknown[] = []) =>
      b.h.database.db.tenant(tid, async (tx) => (await tx.query(sql, args)).rows);
    expect([await rd(a.tenantId, "SELECT id FROM wallet_topups"), await rd(a.tenantId, "SELECT id FROM wallet_billing_events")])
      .toMatchObject([[expect.anything(), expect.anything()], [expect.anything()]]);
    for (const tbl of ["wallet_topups", "wallet_billing_events", "wallets"])
      expect(await rd(o.tenantId, `SELECT tenant_id FROM ${tbl}`), tbl).toEqual([]);
    expect(await rd(o.tenantId, "SELECT id FROM wallet_topups WHERE tenant_id=$1", [a.tenantId])).toEqual([]);
    expect(await (await b.session(o.tenantId)).listTopUps()).toEqual({ items: [] });
    await expectDenied((sql, args) => b.asTenant(a.tenantId, sql, args), [
      ["UPDATE wallet_topups SET status='paid', paid_at=now() WHERE id=$1", [pending.id]],
      ["UPDATE wallet_topups SET refunded=0 WHERE id=$1", [paid.id]],
      ["UPDATE wallet_topups SET paid_at=NULL WHERE id=$1", [paid.id]],
      ["UPDATE wallet_topups SET stripe_payment_intent_id='pi_test_mine' WHERE id=$1", [pending.id]],
      ["DELETE FROM wallet_topups WHERE id=$1", [pending.id]], ["DELETE FROM wallet_billing_events", []],
      ["INSERT INTO wallet_topups (tenant_id,id,amount,currency,created_by,created_at,updated_at,status,paid_at) "
        + "VALUES ($1,$2,100,'usd',$2,now(),now(),'paid',now())", [a.tenantId, randomUUID()]],
      ["INSERT INTO wallet_billing_events (tenant_id,id,topup_id,kind,reference,amount,applied,created_at) "
        + "VALUES ($1,$2,$3,'dispute_reinstated','dp_x',100,100,now())", [a.tenantId, randomUUID(), paid.id]],
      ["INSERT INTO wallet_topups (tenant_id,id,amount,currency,created_by,created_at,updated_at) "
        + "VALUES ($1,$2,100,'usd',$2,now(),now())", [o.tenantId, randomUUID()]],
    ]);
    expect([await b.topupRow(a.tenantId, pending.id), await b.topupRow(a.tenantId, paid.id)])
      .toMatchObject([{ status: "pending", paid_at: null }, { status: "paid", refunded: "1000" }]);
    await b.expectConsistent(a.tenantId);
  });
});
