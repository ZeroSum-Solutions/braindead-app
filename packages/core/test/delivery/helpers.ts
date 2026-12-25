import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import {
  CANCEL_BOOKING_ACTION, MESSAGE_SEND_REQUESTED, messageSendRequestedSchema, type ActionCommand,
  type DeliveryChannel, type DeliveryPurpose, type JsonValue,
} from "@zs/contracts";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture } from "@zs/db/testing";
import {
  createDeliveryWorker, createDispatcher, createFakeProvider, creditWallet, deliveryContentDigest,
  type ActionHandler, type ApprovalStanding, type DeliveryApprovals, type DeliveryProvider,
  type DeliveryReport, type DeliveryWorkerConfig, type DispatchContext, type EdgeDependencies,
} from "../../src/index.js";

export const has = (o: Record<string, unknown>) => expect.objectContaining(o);
export const [START, UNSUBSCRIBE_SECRET] = [Date.parse("2026-10-20T09:00:00.000Z"), "unsubscribe-test-secret-0123456789abcdef"];
export const PRICES = { currency: "usd", email: 2, smsSegment: 3 } as const;
export function manualClock(start = START) {
  let at = start;
  return { now: () => new Date(at), advance(ms: number) { at += ms; }, set(instant: number) { at = instant; } };
}
export type ManualClock = ReturnType<typeof manualClock>;
export function captureError(fn: () => unknown, label = "expected throw"): string {
  try { fn(); } catch (e) { return (e as Error).message; } throw new Error(label);
}
export function fakeApprovals() {
  const records = new Map<string, { messageId: string; digest: string; revoked: boolean }>();
  const port: DeliveryApprovals = {
    async check(tx, input): Promise<ApprovalStanding> {
      const aid = (await tx.query<{ id: string }>(
        "SELECT approval_reference->>'id' AS id FROM actions WHERE tenant_id=$1 AND id=$2", [input.tenantId, input.actionId])).rows[0]?.id;
      const rec = records.get(`${input.tenantId}:${aid}`);
      return !rec || rec.messageId !== input.messageId || rec.digest !== input.contentDigest
        ? "missing" : rec.revoked ? "revoked" : "approved";
    },
  };
  return {
    port,
    approve(tid: string, aid: string, mid: string, d: string) {
      records.set(`${tid}:${aid}`, { messageId: mid, digest: d, revoked: false });
    },
    revoke(tid: string, aid: string) { const rec = records.get(`${tid}:${aid}`); if (rec) rec.revoked = true; },
  };
}

const TEST_SEND_ACTION = "test.message.send";
const sendHandler: ActionHandler = {
  resolveTarget: async (_tx, target) => target,
  handle: async ({ command }) => ({ result: { messageId: (command.payload as { messageId: string }).messageId },
    event: { type: MESSAGE_SEND_REQUESTED, payload: command.payload } }),
};
/** With `notice`, the message goes out as a booking notice, which the plan's email limit never refuses (plans.md PL-27). */
const dispatch = createDispatcher({ [TEST_SEND_ACTION]: sendHandler, [CANCEL_BOOKING_ACTION]: sendHandler });

type Enq = { contactId: string; channel?: DeliveryChannel; purpose?: DeliveryPurpose; body?: string;
  subject?: string; messageId?: string; destination?: string; approve?: boolean; notice?: boolean; raw?: Record<string, unknown> };
type ContactIn = { email?: string | null; phone?: string | null; consent?: Partial<Record<DeliveryChannel, "granted" | "denied">> };
type Extras = { email?: DeliveryProvider; sms?: DeliveryProvider; report?: (e: DeliveryReport) => void;
  service?: <T>(w: (tx: Transaction) => Promise<T>) => Promise<T>; onSettled?: Parameters<typeof createDeliveryWorker>[0]["onSettled"] };

export async function createDeliveryHarness() {
  const [database, clock, approvals, actorId] = [await createTestDatabase(), manualClock(), fakeApprovals(), randomUUID()];
  const fixture = await createTwoTenantFixture(database);
  let provider = createFakeProvider({ clock });
  const service = <T>(w: (tx: Transaction) => Promise<T>) => asService(database.servicePool, w);
  const rows = <T = Record<string, any>>(sql: string, p: unknown[] = []) => service(async (tx) => (await tx.query(sql, p)).rows as T[]);
  const exec = async (sql: string, p: unknown[] = []) => { await service((tx) => tx.query(sql, p)); };
  const workerWith = (over: Partial<DeliveryWorkerConfig> = {}, ex: Extras = {}) => createDeliveryWorker({
    service: ex.service ?? service, approvals: approvals.port, clock, generateId: randomUUID,
    providers: { email: ex.email ?? provider, sms: ex.sms ?? provider },
    config: { workerId: `worker-${randomUUID().slice(0, 8)}`, leaseMs: 60_000, providerTimeoutMs: 5_000, maxAttempts: 4,
      backoffBaseMs: 1_000, backoffMaxMs: 60_000, dedupeMarginMs: 60_000, pricing: PRICES,
      unsubscribe: { secret: UNSUBSCRIBE_SECRET, baseUrl: "https://api.example.test/public/v1/unsubscribe" }, ...over },
    ...(ex.report ? { report: ex.report } : {}), ...(ex.onSettled ? { onSettled: ex.onSettled } : {}),
  });
  const worker = (over: Partial<DeliveryWorkerConfig> = {}, ch: DeliveryProvider = provider) => workerWith(over, { email: ch, sms: ch });
  const contact = async (tid: string, inp: ContactIn = {}) => {
    const [id, email] = [randomUUID(), inp.email === undefined ? `guest-${randomUUID().slice(0, 8)}@haldenrowe.example` : inp.email];
    await service(async (tx) => {
      await tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) "
        + "VALUES ($1,$2,'Halden Guest',$3,$4,$5,$5)", [tid, id, email, inp.phone ?? null, clock.now()]);
      for (const [ch, s] of Object.entries(inp.consent ?? {}))
        await tx.query("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) "
          + "VALUES ($1,$2,$3::crm_consent_channel,$4,'test',$5)", [tid, id, ch, s, clock.now()]);
    });
    return id;
  };
  const enqueue = async (tid: string, inp: Enq) => {
    const [messageId, approvalId, channel] = [inp.messageId ?? randomUUID(), randomUUID(), inp.channel ?? "email"];
    const payload = inp.raw ?? { messageId, contactId: inp.contactId, channel, purpose: inp.purpose ?? "transactional",
      ...(channel === "email" ? { subject: inp.subject ?? "Your booking" } : {}),
      body: inp.body ?? "Thanks for booking with Halden & Rowe.",
      ...(inp.destination === undefined ? {} : { destination: inp.destination }) };
    if (!inp.raw && inp.approve !== false)
      approvals.approve(tid, approvalId, messageId, deliveryContentDigest(messageSendRequestedSchema.parse(payload)));
    const cmd: ActionCommand = { actionType: inp.notice ? CANCEL_BOOKING_ACTION : TEST_SEND_ACTION, target: { tenantId: tid, type: "message", id: messageId },
      approvalReference: { tenantId: tid, id: approvalId }, idempotencyKey: `send:${randomUUID()}`,
      payload: (inp.raw ?? messageSendRequestedSchema.parse(payload)) as JsonValue };
    const { idempotencyKey: _k, ...binding } = cmd;
    const ctx: DispatchContext = { tenantId: tid, actor: { tenantId: tid, id: actorId }, db: database.db, clock, config: {},
      generateId: randomUUID, resolveApproval: async () => ({ ...binding, tenantId: tid, actorId }) };
    await dispatch(ctx, cmd); return { messageId, approvalId };
  };
  const delivery = async (tid: string, mid: string) =>
    (await rows("SELECT * FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [tid, mid]))[0]!;
  const wallet = async (tid: string) => {
    const r = (await rows<{ balance: string; reserved: string }>("SELECT balance, reserved FROM wallets WHERE tenant_id=$1", [tid]))[0];
    return { balance: Number(r?.balance ?? 0), reserved: Number(r?.reserved ?? 0) };
  };
  const edge: EdgeDependencies = { db: database.db, clock, generateId: randomUUID };
  return {
    database, fixture, clock, approvals, service, worker, workerWith, contact, enqueue, delivery, wallet, rows, exec, edge,
    get provider() { return provider; },
    credit: async (tid: string, amount: number) => {
      await service((tx) => creditWallet(tx, { tenantId: tid, ledgerId: randomUUID(), amount,
        idempotencyKey: `credit:${randomUUID()}`, now: clock.now() }));
    },
    delIs: async (tid: string, mid: string, match: Record<string, unknown>) => {
      const row = await delivery(tid, mid); expect(row).toMatchObject(match); return row;
    },
    walIs: async (tid: string, before: { balance: number; reserved: number }, dBal = 0, dRes = 0) =>
      expect(await wallet(tid)).toEqual({ balance: before.balance + dBal, reserved: before.reserved + dRes }),
    deliveries: async (tid: string, n: number) => {
      const cid = await contact(tid); for (let i = 0; i < n; i += 1) await enqueue(tid, { contactId: cid }); await worker().ingest();
      return (await rows<{ id: string }>("SELECT id FROM message_deliveries WHERE tenant_id=$1 ORDER BY id", [tid])).map((r) => r.id);
    },
    captures: async (tid: string) => (await rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tid])).length,
    attempts: (tid: string, did: string) => rows(
      "SELECT attempt,kind,outcome,error_code FROM message_delivery_attempts WHERE tenant_id=$1 AND delivery_id=$2 ORDER BY attempt",
      [tid, did]),
    reservations: async (tid: string, did: string) =>
      (await rows<{ status: string }>("SELECT status FROM wallet_reservations WHERE tenant_id=$1 AND delivery_id=$2", [tid, did]))
        .map((r) => r.status).sort(),
    setConsent: (tid: string, cid: string, ch: DeliveryChannel, s: "granted" | "denied") => exec(
      "INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) "
      + "VALUES ($1,$2,$3::crm_consent_channel,$4,'test',$5) "
      + "ON CONFLICT (tenant_id,contact_id,channel) DO UPDATE SET status=excluded.status", [tid, cid, ch, s, clock.now()]),
    setEmail: (tid: string, cid: string, email: string | null) =>
      exec("UPDATE crm_contacts SET normalized_email=$3 WHERE tenant_id=$1 AND id=$2", [tid, cid, email]),
    suppress: (tid: string, ch: DeliveryChannel, addr: string, reason = "complaint", source = "test") => exec(
      "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [tid, ch, addr, reason, source, clock.now()]),
    tenant: async () => {
      const tid = randomUUID(); await exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Halden & Rowe')", [tid]); return tid;
    },
    reset: async () => {
      await exec("UPDATE message_deliveries SET status='dead',final_reason='test_reset',lease_token=NULL,lease_owner=NULL,"
        + "lease_expires_at=NULL WHERE status NOT IN ('sent','blocked','dead')");
      await exec("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [clock.now()]);
      provider = createFakeProvider({ clock });
    },
    close: () => database.close(),
  };
}
export type DeliveryHarness = Awaited<ReturnType<typeof createDeliveryHarness>>;

export function useDeliverySuite(opts: {
  credit?: number; setup?: (h: DeliveryHarness) => Promise<void>;
  each?: (h: DeliveryHarness, tid: string) => Promise<void>; after?: () => Promise<void>;
} = {}) {
  let h!: DeliveryHarness, tenant = "", seq = 0;
  beforeAll(async () => { h = await createDeliveryHarness(); await opts.setup?.(h); });
  beforeEach(async () => {
    tenant = await h.tenant(); if (opts.credit) await h.credit(tenant, opts.credit); await opts.each?.(h, tenant);
  });
  afterEach(async () => { await opts.after?.(); await h.reset(); });
  afterAll(async () => { await h?.close(); });
  return {
    get h() { return h; }, get tenant() { return tenant; },
    wal: (tid = tenant) => h.wallet(tid), del: (mid: string, tid = tenant) => h.delivery(tid, mid),
    cap: (tid = tenant) => h.captures(tid), resv: (did: string, tid = tenant) => h.reservations(tid, did),
    att: (did: string, tid = tenant) => h.attempts(tid, did), enq: (inp: Enq, tid = tenant) => h.enqueue(tid, inp),
    rows: <T = Record<string, any>>(sql: string, p?: unknown[]) => h.rows<T>(sql, p),
    exec: (sql: string, p?: unknown[]) => h.exec(sql, p), svc: <T>(w: (tx: Transaction) => Promise<T>) => h.service(w),
    w: (over?: Partial<DeliveryWorkerConfig>, ch?: DeliveryProvider) => h.worker(over, ch),
    run: (over?: Partial<DeliveryWorkerConfig>, ch?: DeliveryProvider) => h.worker(over, ch).runOnce(),
    adv: (ms: number) => h.clock.advance(ms), set: (ms: number) => h.clock.set(ms),
    delIs: (mid: string, m: Record<string, unknown>, tid = tenant) => h.delIs(tid, mid, m),
    walIs: (b: { balance: number; reserved: number }, dBal = 0, dRes = 0, tid = tenant) => h.walIs(tid, b, dBal, dRes),
    step: async (w: ReturnType<DeliveryHarness["worker"]>, ms: number) => { h.clock.advance(ms); return w.runOnce(); },
    send: async (inOpts: Partial<Enq> & ContactIn = {}, tid = tenant) => {
      const contactId = inOpts.contactId ?? await h.contact(tid, inOpts);
      return { contactId, ...(await h.enqueue(tid, { ...inOpts, contactId })) };
    },
    smsSend: async (body = "Your table is ready at 7.", tid = tenant) => {
      const phone = `+1555556${String(1000 + ++seq)}`;
      const contactId = await h.contact(tid, { phone, consent: { sms: "granted" } });
      return { ...(await h.enqueue(tid, { contactId, channel: "sms", body })), phone, contactId };
    },
  };
}
