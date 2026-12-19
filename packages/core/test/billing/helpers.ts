// M5 billing & Hub plan harnesses (stripe.md S-1..S-7, plans.md PL-4..PL-27) on local Postgres. Synthetic data.
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { HubPlan, MemberRole, PlanInterval } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { createSession, type EdgeDependencies, type Session } from "../../src/edge/session.js";
import {
  createAutomationAdmin, createBillingWorker, createStripeSubscriptionReader, lockTenantPlan, planGate, recordStripeEvent,
  setShopifyBilling, stripeConfigSchema, stripeEventSchema, type BillingWorkerConfig, type CheckoutSessionRequest, type StripeClient,
} from "../../src/index.js";
import { createDeliveryHarness } from "../delivery/helpers.js";
import { startFakeStripePlans } from "./fake-stripe-plans.js";
import { PLAN_SECRET_KEY, plansClient, READ_KEY, subscription, unix } from "./plan-helpers.js";

export const DAY = 86_400_000;
export const stripeId = (p: string) => `${p}_test_${randomBytes(12).toString("hex")}`;
export const conflict = (reason: string, extra: Record<string, unknown> = {}) => ({ code: "Conflict", details: { reason, ...extra } });
export const planLimit = (resource: string, limit: number, used?: number) =>
  conflict("plan_limit", { resource, limit, ...(used === undefined ? {} : { used }) });
export const enableKind = (agentKind: string) =>
  ({ agentKind, enabled: true, quietStartMinute: 0, quietEndMinute: 0, timeZone: "UTC", expectedRevision: 0, config: {} });
export const invite = (s: Session) => s.inviteMember({ email: `${randomUUID()}@haldenrowe.example`, role: "staff" }, randomUUID());
export const expectDenied = async (
  run: (sql: string, params: unknown[]) => Promise<unknown>, cases: ReadonlyArray<[string, unknown[]]>,
) => { for (const [sql, params] of cases) await expect(run(sql, params), sql).rejects.toMatchObject({ code: "42501" }); };

export function stubStripe(over: { minTopUp?: number; maxTopUp?: number } = {}) {
  const calls: CheckoutSessionRequest[] = [], sessions = new Map<string, string>();
  const client: StripeClient = {
    config: stripeConfigSchema.parse({
      secretKey: ["sk", "test", "x".repeat(24)].join("_"), successUrl: "https://app.haldenrowe.example/wallet/paid",
      cancelUrl: "https://app.haldenrowe.example/wallet", minTopUp: over.minTopUp ?? 500, maxTopUp: over.maxTopUp ?? 50_000,
    }),
    async createCheckoutSession(req) {
      calls.push(req);
      let id = sessions.get(req.topupId);
      if (!id) { id = stripeId("cs"); sessions.set(req.topupId, id); }
      return { id, url: `https://checkout.stripe.test/c/pay/${id}` };
    },
  };
  return { client, calls, sessionFor: (id: string) => sessions.get(id)! };
}

export interface PaidTopUp { tenantId: string; id: string; amount: number; sessionId: string; paymentIntent: string; chargeId: string }
export interface WalletState { balance: number; reserved: number; owed: number }

export async function createBillingHarness() {
  const h = await createDeliveryHarness(), stripe = stubStripe(), owners = new Map<string, string>();
  const svc = (sql: string, params: unknown[] = []) => h.service((tx) => tx.query(sql, params));
  const now = () => h.clock.now(), adv = (ms: number) => h.clock.advance(ms), plus = (ms: number) => new Date(now().getTime() + ms);
  const row = async <T = Record<string, any>>(sql: string, params: unknown[] = []) => (await h.rows<T>(sql, params))[0]!;
  const asTenant = (tid: string, sql: string, params: unknown[] = []) => h.database.db.tenant(tid, (tx) => tx.query(sql, params));
  const deps = (billing = true): EdgeDependencies =>
    ({ db: h.database.db, clock: h.clock, generateId: randomUUID, ...(billing ? { billing: { stripe: stripe.client } } : {}) });
  const addMember = async (tid: string, role: MemberRole) => {
    const uid = randomUUID(), mid = randomUUID();
    await svc("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tid, mid, `${role}-${mid.slice(0, 8)}@haldenrowe.example`, uid, role, now()]);
    return uid;
  };
  const owner = async (tid: string) => {
    let uid = owners.get(tid); if (!uid) { uid = await addMember(tid, "owner"); owners.set(tid, uid); } return uid;
  };
  const session = async (tid: string, o: { billing?: boolean; role?: MemberRole } = {}): Promise<Session> => {
    const actorId = o.role === "staff" ? await addMember(tid, "staff") : await owner(tid);
    return createSession(deps(o.billing ?? true), { tenantId: tid, actorId });
  };
  const tenant = async () => { const id = await h.tenant(); await owner(id); return id; };
  const startTopUp = async (tid: string, amount: number) => {
    const s = await (await session(tid)).createTopUp({ amount }, `topup-${randomUUID()}`);
    return { ...s, sessionId: stripe.sessionFor(s.topup.id) };
  };
  const deliver = (payload: Record<string, unknown>) =>
    recordStripeEvent(h.database.db, { event: stripeEventSchema.parse(payload), payload, now: now() });
  const event = (type: string, object: Record<string, unknown>, id = stripeId("evt")) => ({
    id, object: "event", api_version: "2026-09-30.acacia", type, livemode: false,
    created: unix(now()), pending_webhooks: 1, data: { object },
  });
  const checkoutSession = (i: {
    tenantId: string; topupId: string; sessionId: string; amount: number; paymentIntent: string | null;
    paymentStatus?: "paid" | "unpaid" | "no_payment_required"; currency?: string; status?: string;
  }) => ({
    id: i.sessionId, object: "checkout.session", mode: "payment", status: i.status ?? "complete",
    payment_status: i.paymentStatus ?? "paid", amount_total: i.amount, amount_subtotal: i.amount, currency: i.currency ?? "usd",
    payment_intent: i.paymentIntent, client_reference_id: i.topupId, livemode: false,
    metadata: { zs_tenant: i.tenantId, zs_topup: i.topupId },
  });
  const charge = (t: PaidTopUp, amt: number) => ({ id: t.chargeId, object: "charge", amount: t.amount, amount_captured: t.amount,
    amount_refunded: amt, currency: "usd", paid: true, refunded: amt >= t.amount, payment_intent: t.paymentIntent, livemode: false });
  const dispute = (t: PaidTopUp, id: string, amount: number, status: string) => ({ id, object: "dispute", amount, currency: "usd",
    charge: t.chargeId, payment_intent: t.paymentIntent, reason: "fraudulent", status, livemode: false });
  const worker = (config: BillingWorkerConfig = {}) =>
    createBillingWorker({ service: h.service, clock: h.clock, generateId: randomUUID, config });
  const topupRow = (tid: string, id: string) => row("SELECT * FROM wallet_topups WHERE tenant_id=$1 AND id=$2", [tid, id]);
  const eventRow = (id: string) => row("SELECT * FROM stripe_events WHERE id=$1", [id]);
  const paidTopUp = async (tid: string, amount: number): Promise<PaidTopUp> => {
    const { topup, sessionId } = await startTopUp(tid, amount), pi = stripeId("pi");
    await deliver(event("checkout.session.completed", checkoutSession({ tenantId: tid, topupId: topup.id, sessionId, amount,
      paymentIntent: pi })));
    await worker().runOnce();
    expect((await topupRow(tid, topup.id)).status).toBe("paid");
    return { tenantId: tid, id: topup.id, amount, sessionId, paymentIntent: pi, chargeId: stripeId("ch") };
  };
  const sum = async (sql: string, tid: string) => Number((await row<{ s: string | null }>(sql, [tid])).s ?? 0);
  const wallet = async (tid: string): Promise<WalletState> => {
    const r = (await h.rows<{ balance: string; reserved: string; owed: string }>(
      "SELECT balance, reserved, owed FROM wallets WHERE tenant_id=$1", [tid]))[0];
    return { balance: Number(r?.balance ?? 0), reserved: Number(r?.reserved ?? 0), owed: Number(r?.owed ?? 0) };
  };
  const ledgerSum = (tid: string) => sum("SELECT sum(amount)::text AS s FROM wallet_ledger WHERE tenant_id=$1", tid);
  const expectConsistent = async (tid: string): Promise<WalletState> => {
    const s = await wallet(tid);
    expect(s.balance).toBe(await ledgerSum(tid));
    expect([s.balance >= 0, s.owed >= 0, s.reserved <= s.balance]).toEqual([true, true, true]);
    expect(s.reserved).toBe(await sum("SELECT sum(amount)::text AS s FROM wallet_reservations WHERE tenant_id=$1 AND status='held'", tid));
    return s;
  };
  const billingEvents = (tid: string) => h.rows<Record<string, any>>(
    "SELECT kind::text AS kind, reference, amount::int AS amount, applied::int AS applied "
      + "FROM wallet_billing_events WHERE tenant_id=$1 ORDER BY created_at, kind", [tid]);
  const deliveryIds = async (tid: string, n: number) => {
    const cid = await h.contact(tid);
    for (let i = 0; i < n; i += 1) await h.enqueue(tid, { contactId: cid });
    await h.worker().ingest();
    return (await h.rows<{ id: string }>("SELECT id FROM message_deliveries WHERE tenant_id=$1 ORDER BY id", [tid])).map((r) => r.id);
  };
  const settle = async () => {
    await svc("UPDATE stripe_events SET processed_at=$1, outcome='test_reset' WHERE processed_at IS NULL", [now()]); await h.reset();
  };
  return {
    h, stripe, svc, now, adv, plus, row, asTenant, deps, session, owner, tenant, startTopUp, deliver, event, checkoutSession,
    charge, dispute, worker, paidTopUp, wallet, ledgerSum, expectConsistent, topupRow, eventRow, billingEvents, deliveryIds,
    settle, close: () => h.close(),
  };
}
export type BillingHarness = Awaited<ReturnType<typeof createBillingHarness>>;

export async function createPlanHarness() {
  const b = await createBillingHarness();
  const fake = await startFakeStripePlans({ secretKeys: [PLAN_SECRET_KEY, READ_KEY], clock: b.now });
  const planSession = async (tid: string, o: { plans?: boolean; trialDays?: number; actorId?: string; voiceWebhook?: boolean } = {}) => {
    const plans = o.plans === false ? {} : { plans: plansClient(fake.url, { trialDays: o.trialDays ?? 14 }) };
    return createSession({ db: b.h.database.db, clock: b.h.clock, generateId: randomUUID,
      ...(o.voiceWebhook === false ? {} : { voiceWebhook: true }), billing: { stripe: b.stripe.client, ...plans },
    }, { tenantId: tid, actorId: o.actorId ?? await b.owner(tid) });
  };
  const worker = (reader = true) => createBillingWorker({
    service: b.h.service, clock: b.h.clock, generateId: randomUUID, config: { planGraceDays: 7, backoffBaseMs: 1 },
    ...(reader ? { subscriptions: createStripeSubscriptionReader({ config: { secretKey: READ_KEY, baseUrl: fake.url } }) } : {}),
  });
  const planRow = async (tid: string) => (await b.h.rows<Record<string, any>>("SELECT * FROM tenant_plans WHERE tenant_id=$1", [tid]))[0];
  const checkoutRow = (tid: string, id: string) => b.row("SELECT * FROM plan_checkouts WHERE tenant_id=$1 AND id=$2", [tid, id]);
  const view = async (tid: string, opts?: { features?: boolean; freeTier?: boolean }) => (await planSession(tid)).getBillingPlan(opts);
  const subEvent = (type: string, sub: ReturnType<typeof subscription>) => b.event(type, { ...sub });
  const invoiceEvent = (type: string, sub: ReturnType<typeof subscription>, id: string) => b.event(type, {
    id, object: "invoice", customer: sub.customer, amount_due: 9_900, currency: "usd",
    parent: { type: "subscription_details", subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    status_transitions: { paid_at: type === "invoice.paid" ? unix(b.now()) : null },
  });
  const setSub = async (sub: ReturnType<typeof subscription>, status: string, type = "customer.subscription.updated", extra = {}) => {
    const next = { ...sub, status, ...extra }; fake.subscriptions.set(sub.id, next);
    await b.deliver(subEvent(type, next)); return worker().runOnce();
  };
  const failInv = async (sub: ReturnType<typeof subscription>, id = stripeId("in"), created?: Date | null) => {
    const ev = invoiceEvent("invoice.payment_failed", sub, id);
    await b.deliver(created === undefined ? ev : created === null ? { ...ev, created: undefined } : { ...ev, created: unix(created) });
    await worker().runOnce(); return id;
  };
  const subscribe = async (tid: string, i: { plan?: HubPlan; interval?: PlanInterval; status?: string; extra?: number } = {}) => {
    const plan = i.plan ?? "studio", interval = i.interval ?? "month", extra = i.extra ?? 0;
    const started = await (await planSession(tid)).startPlanCheckout({ plan, interval, extraConnections: extra }, `plan-${randomUUID()}`);
    const customer = (await planRow(tid))?.stripe_customer_id ?? stripeId("cus");
    const sub = subscription({ id: stripeId("sub"), customer, tenantId: tid, checkoutId: started.checkout.id,
      status: i.status ?? "active", at: b.now(), plan, interval, founding: started.checkout.founding,
      ...(extra ? { extraConnections: extra } : {}) });
    fake.subscriptions.set(sub.id, sub);
    await b.deliver(b.event("checkout.session.completed", { id: stripeId("cs"), object: "checkout.session", mode: "subscription",
      status: "complete", customer, subscription: sub.id, metadata: { zs_tenant: tid, zs_checkout: started.checkout.id } }));
    await worker().runOnce();
    return { started, sub, customer };
  };
  const gate = (tid: string, action: string, payload?: unknown) =>
    b.h.database.db.tenant(tid, (tx) => planGate(tx, tid, action, b.now(), payload));
  const ownerMemberId = async (tid: string) =>
    (await b.row<{ id: string }>("SELECT id FROM tenant_members WHERE tenant_id=$1 AND role='owner' LIMIT 1", [tid])).id;
  const createToken = async (tid: string) => createAutomationAdmin(
    b.deps(), { keySecrets: { current: ["test", "plan", "k".repeat(32)].join("-") } }, { tenantId: tid, actorId: await b.owner(tid) },
  ).createToken({ name: "flow", scopes: ["contacts:propose"] }, `token-${randomUUID()}`);
  const seedConnection = async (tid: string, toolkit = "gmail", status = "active", domain = "haldenrowe.example") =>
    b.svc(`INSERT INTO connections (tenant_id,id,tier,toolkit,composio_account_id,external_account_id,account_domain,account_label,
             status,connected_by,last_checked_at,created_at,updated_at) VALUES ($1,$2,'composio',$3,$4,'1',$5,$6,$7,$8,$9,$9,$9)`,
    [tid, randomUUID(), toolkit, `ca_${randomUUID().slice(0, 8)}`, domain, status === "disconnected" ? null : "Shop",
      status, await ownerMemberId(tid), b.now()]);
  const setAgent = (tid: string, kind: string, c: { enabled?: boolean; killed?: boolean; budget?: number; quiet?: [number, number] }) =>
    b.svc(`INSERT INTO agent_settings (tenant_id,agent_kind,enabled,killed_at,killed_by,updated_at,max_cost_micros_per_day,
             quiet_start_minute,quiet_end_minute,time_zone) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'UTC')
           ON CONFLICT (tenant_id,agent_kind) DO UPDATE SET enabled=$3,killed_at=$4,killed_by=$5,updated_at=$6,
             max_cost_micros_per_day=$7,quiet_start_minute=$8,quiet_end_minute=$9`,
    [tid, kind, c.enabled ?? false, c.killed ? b.now() : null, c.killed ? randomUUID() : null, b.now(),
      c.budget ?? 1_000_000, c.quiet?.[0] ?? 0, c.quiet?.[1] ?? 0]);
  const beat = (runner: string, ageSec = 0, freshSec = 1800) => b.svc(
    `INSERT INTO runner_heartbeats (runner,beat_at,fresh_for_seconds) VALUES ($1,$2,$3)
     ON CONFLICT (runner) DO UPDATE SET beat_at=$2,fresh_for_seconds=$3`, [runner, b.plus(-ageSec * 1000), freshSec]);
  const linkShop = async (tid: string, base: number, prefix = "halden") => {
    const n = base + Math.floor(Math.random() * 1_000_000);
    await b.h.service((tx) => setShopifyBilling(tx, {
      tenantId: tid, shop: { id: `gid://shopify/Shop/${n}`, domain: `${prefix}-${n}.myshopify.com` }, now: b.now(), graceDays: 7,
    }));
  };
  async function waitForPlanLock<T>(
    tid: string, work: () => Promise<T>, opts: { whileLocked?: (tx: Transaction) => Promise<unknown>; waitMs?: number } = {},
  ) {
    let locked!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => { locked = r; }), done = new Promise<void>((r) => { release = r; });
    const holder = b.h.service(async (tx) => { await lockTenantPlan(tx, tid); await opts.whileLocked?.(tx); locked(); await done; });
    await ready;
    let settled = false;
    const pending = work().finally(() => { settled = true; }); pending.catch(() => undefined);
    try { await new Promise((r) => setTimeout(r, opts.waitMs ?? 150)); expect(settled, "ran past held plan lock").toBe(false); }
    finally { release(); await holder; }
    return pending;
  }
  const reset = async () => { await b.settle(); fake.subscriptions.clear(); fake.skewMs = 0; };
  const close = async () => { await fake.close(); await b.close(); };
  return {
    b, fake, planSession, worker, planRow, checkoutRow, view, subEvent, invoiceEvent, setSub, failInv, subscribe,
    gate, ownerMemberId, createToken, seedConnection, setAgent, beat, linkShop, waitForPlanLock, reset, close,
  };
}
export type PlanHarness = Awaited<ReturnType<typeof createPlanHarness>>;
