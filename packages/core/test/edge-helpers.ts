import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { ActionError, type ActionCommand, type FollowUpSettings, type MemberRole } from "@zs/contracts";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase } from "@zs/db/testing";
import {
  FAKE_MODEL_PRICES, approvalForAction, approvalsFromRecords, browserConfig, createBrowserRunnerService,
  createBrowserSession, createDeliveryWorker, createFollowUpAgent, createMemoryArtifactStore, createPublicSession,
  createSession, createStaticCredentialResolver, creditWallet, fixturePdf, getWallet, setGlobalAgentSwitch,
  settleReplyDelivery, startFixtureSite, type BrowserConfig, type EdgeDependencies, type FixtureSite, type Session,
} from "../src/index.js";

export const HOUR = 3_600_000, DAY = 24 * HOUR;
export const ATTEST = { termsAllowAutomatedAccess: true, notInsurerOrPayerPortal: true } as const;
export const BASE_FU: FollowUpSettings = {
  enabled: true, maxDraftsPerDay: 10, maxDraftsPerContact: 1, contactWindowHours: 168,
  waitHours: 24, lookbackDays: 14, quietStartMinute: 21 * 60, quietEndMinute: 8 * 60, timeZone: "UTC",
};
type Svc = <T>(w: (tx: Transaction) => Promise<T>) => Promise<T>;
type FuCfg = Partial<FollowUpSettings> & { maxCostMicrosPerDay?: number };
type Inq = { name?: string; email?: string; notes?: string | null; phone?: string | null };
export function mkClock(start: string | number) {
  let ms = typeof start === "string" ? Date.parse(start) : start;
  return { clock: { now: () => new Date(ms) }, get now() { return ms; }, set now(v: number) { ms = v; }, add: (d: number) => (ms += d) };
}
export async function rejected(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; } throw new Error("Expected a rejection");
}
export async function rejection(p: Promise<unknown>): Promise<ActionError> {
  const e = await rejected(p); if (e instanceof ActionError) return e; throw e;
}
export const errReason = (e: unknown) => (e as { details?: { reason?: string } }).details?.reason;
export const expectErr = (p: Promise<unknown>, code: string, reason?: string) =>
  expect(p).rejects.toMatchObject(reason ? { code, details: { reason } } : { code });
export const expectAll = async (fns: (() => Promise<unknown>)[], err: unknown) => {
  for (const fn of fns) await expect(fn()).rejects.toBeInstanceOf(err);
};
export const mkCmd = (
  tenantId: string, actionType: string, targetType: string, targetId: string,
  payload: Record<string, unknown>, idempotencyKey: string = randomUUID(),
): ActionCommand => ({
  actionType, target: { tenantId, type: targetType, id: targetId },
  approvalReference: { tenantId, id: randomUUID() }, idempotencyKey, payload: payload as ActionCommand["payload"],
});
export function openBase(database: TestDatabase, start: string | number) {
  const clk = mkClock(start), service: Svc = (w) => asService(database.servicePool, w);
  const rows = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) =>
    service(async (tx) => (await tx.query(sql, p)).rows as T[]);
  const count = async (sql: string, p: unknown[] = []) => Number((await rows<{ n: string }>(sql, p))[0]!.n);
  const deps = (): EdgeDependencies => ({ db: database.db, clock: clk.clock, generateId: randomUUID });
  const session = (actorId: string, tenantId: string): Session => createSession(deps(), { tenantId, actorId });
  const addMember = async (tenantId: string, role: MemberRole, at = clk.now) => {
    const userId = randomUUID(), memberId = randomUUID();
    await service((tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tenantId, memberId, `${role}-${memberId.slice(0, 8)}@example.com`, userId, role, new Date(at)]));
    return { userId, memberId };
  };
  return { database, clk, service, rows, count, deps, session, addMember, close: () => database.close() };
}
export async function openTwoTenant(start: string | number) {
  const database = await createTestDatabase(), fixture = await createTwoTenantFixture(database), b = openBase(database, start);
  return {
    ...b, fixture, a: fixture.a.tenantId, b: fixture.b.tenantId,
    runA: (sql: string, p: unknown[] = []) => fixture.a.run((tx) => tx.query(sql, p)),
    runB: (sql: string, p: unknown[] = []) => fixture.b.run((tx) => tx.query(sql, p)),
    session: (actorId: string, tenantId = fixture.a.tenantId) => b.session(actorId, tenantId),
  };
}
export async function seedBookable(
  service: Svc, tenantId: string, at: number,
  opts: { start?: number; end?: number; horizon?: number; withPage?: boolean } = {},
) {
  const resourceId = randomUUID(), pageId = randomUUID();
  const weekly = JSON.stringify([1, 2, 3, 4, 5, 6, 7].map((d) => ({
    weekday: d, windows: [{ startMinute: opts.start ?? 540, endMinute: opts.end ?? 1020 }],
  })));
  await service(async (tx) => {
    await tx.query("INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,"
      + "slot_step_minutes,buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)"
      + " VALUES ($1,$2,'UTC',$3::jsonb,'[]'::jsonb,60,60,0,0,0,$4)", [tenantId, resourceId, weekly, opts.horizon ?? 525600]);
    if (opts.withPage !== false) {
      await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at)"
        + " VALUES ($1,$2,'Book',true,'v1',$3)", [tenantId, pageId, new Date(at)]);
      await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position)"
        + " VALUES ($1,$2,$3,0)", [tenantId, pageId, resourceId]);
    }
  });
  return { resourceId, pageId };
}
export async function waitForLock(pool: TestDatabase["pool"], holderPid: number, tries = 500) {
  for (let i = 0; ; i += 1) {
    const q = "SELECT 1 FROM pg_stat_activity WHERE datname=current_database()"
      + " AND wait_event_type='Lock' AND $1::int=ANY(pg_blocking_pids(pid))";
    if ((await pool.query(q, [holderPid])).rowCount) return;
    if (i > tries) throw new Error("work never waited on the lock");
    await new Promise((r) => setTimeout(r, 10));
  }
}
export async function holdLock(service: Svc, sql: string, params: unknown[]) {
  let release!: () => void, locked!: () => void;
  const held = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { locked = r; });
  const done = service(async (tx) => { await tx.query(sql, params); locked(); await held; });
  await ready; return { release, done };
}
export function mkDeliveryWorker(
  service: Svc, provider: Parameters<typeof createDeliveryWorker>[0]["providers"]["email"],
  clock: { now(): Date }, workerId: string,
) {
  return createDeliveryWorker({
    service, providers: { email: provider, sms: provider }, approvals: approvalsFromRecords(approvalForAction, clock),
    onSettled: async (tx, t, id, out, at) => { await settleReplyDelivery(tx, t, id, out, at); },
    clock, generateId: randomUUID, report: () => undefined,
    config: { workerId, leaseMs: 60_000, providerTimeoutMs: 5_000, pricing: { currency: "usd", email: 2, smsSegment: 3 },
      unsubscribe: { secret: "unsubscribe-test-secret-0123456789abcdef", baseUrl: "https://api.example.test/public/v1/unsubscribe" } },
  });
}
export async function openFollowUpWorld(start: string, twoPages = false) {
  const env = await openTwoTenant(start), { resourceId, pageId } = await seedBookable(env.service, env.a, env.clk.now);
  if (twoPages) await seedBookable(env.service, env.b, env.clk.now);
  const owner = (await env.addMember(env.a, "owner")).userId, staff = (await env.addMember(env.a, "staff")).userId;
  const ownerB = (await env.addMember(env.b, "owner")).userId;
  let epoch = env.clk.now, slot = 0;
  const inquiry = async (arg: string | Inq = {}) => {
    const inp = typeof arg === "string" ? { name: arg } : arg;
    const known = inp.email === undefined ? null : (await env.rows<{ id: string }>(
      "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [env.a, inp.email]))[0]?.id ?? null;
    const n = slot++, day = Math.floor(env.clk.now / DAY) * DAY + (21 + Math.floor(n / 8)) * DAY;
    const email = inp.email ?? `guest-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    const reply = await createPublicSession(env.deps(), { tenantId: env.a, pageId }).request({
      resourceId, startsAt: new Date(day + (9 + (n % 8)) * HOUR).toISOString(), name: inp.name ?? "Halden Guest",
      email, phone: inp.phone ?? null, notes: inp.notes ?? "Do you have parking?",
      consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" }, randomUUID());
    if (known) await env.session(owner).linkIntakeItem(reply.requestId, { contactId: known }, randomUUID());
    const [it] = await env.rows<{ contact_id: string }>(
      "SELECT contact_id FROM intake_items WHERE tenant_id=$1 AND id=$2", [env.a, reply.requestId]);
    return { itemId: reply.requestId, contactId: it!.contact_id, email };
  };
  const dueInquiries = async (n: number) => {
    const made = []; for (let i = 0; i < n; i += 1) made.push(await inquiry(`Guest ${i}`)); env.clk.add(25 * HOUR); return made;
  };
  const configure = async (settings: FuCfg = {}) => {
    const s = env.session(owner), st = await s.getFollowUpStatus(); if (st.killed) await s.resumeFollowUp({}, randomUUID());
    return (await s.updateFollowUpSettings({ ...BASE_FU, ...settings, expectedRevision: st.revision }, randomUUID())).result;
  };
  const nextEpoch = async (settings: FuCfg = {}) => {
    epoch += 30 * DAY; env.clk.now = epoch; slot = 0; await configure(settings);
    await env.service((tx) => setGlobalAgentSwitch(tx, { killed: false, now: env.clk.clock.now() })); return epoch;
  };
  const agent = (model: Parameters<typeof createFollowUpAgent>[1]["model"], max = 50, timeout?: number) =>
    createFollowUpAgent(env.deps(), { model, maxCandidatesPerRun: max, ...(timeout ? { modelTimeoutMs: timeout } : {}) });
  return { ...env, resourceId, pageId, owner, staff, ownerB, inquiry, dueInquiries, configure, nextEpoch, agent };
}
export async function openBrowserEnv(start = "2026-10-20T12:00:00.000Z", reserve = 100, allowLoopback = true) {
  const base = openBase(await createTestDatabase(), start), sites: FixtureSite[] = [];
  const config: BrowserConfig = browserConfig({
    stepPrice: 10, modelPrices: FAKE_MODEL_PRICES, allowLoopback, stepModelReserveMicros: reserve,
  });
  const world = async (opts: {
    credit?: number; maxRunsPerDay?: number; maxCostMicrosPerDay?: number; username?: string; password?: string;
    credentials?: boolean; invoices?: { name: string; bytes: Uint8Array }[]; extraHtml?: string;
    redirect?: string; signInPath?: string; allowedPaths?: string[];
  } = {}) => {
    const tenantId = randomUUID();
    await base.service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Clinic')", [tenantId]));
    const owner = (await base.addMember(tenantId, "owner")).userId, staff = (await base.addMember(tenantId, "staff")).userId;
    await base.service((tx) => creditWallet(tx, { tenantId, ledgerId: randomUUID(), amount: opts.credit ?? 100_000,
      idempotencyKey: `credit:${randomUUID()}`, now: base.clk.clock.now() }));
    const username = opts.username ?? "buyer@clinic.example", password = opts.password ?? "p4ss-PLANTED-7731-zq";
    const site = await startFixtureSite({
      username, password, invoices: opts.invoices ?? [
        { name: "2026-09-001.pdf", bytes: fixturePdf("one") }, { name: "2026-09-002.pdf", bytes: fixturePdf("two") }],
      ...(opts.extraHtml ? { listExtraHtml: opts.extraHtml } : {}), ...(opts.redirect ? { signInRedirect: opts.redirect } : {}),
    }); sites.push(site);
    const store = createMemoryArtifactStore(), secretRef = `browser/${tenantId}/supplier`;
    const secrets = opts.credentials === false ? {} : { [secretRef]: { username, password } };
    const runnerWith = (cfg: BrowserConfig) => createBrowserRunnerService({
      service: base.service, clock: base.clk.clock, generateId: randomUUID, newToken: () => `${randomUUID()}${randomUUID()}`,
      config: cfg, credentials: createStaticCredentialResolver(secrets), artifacts: store });
    const runner = runnerWith(config);
    const sessionFor = (actor: string, cfg: BrowserConfig = config) =>
      createBrowserSession(base.deps(), { tenantId, actorId: actor }, { config: cfg, artifacts: store });
    await sessionFor(owner).updateSettings({ expectedRevision: 0, enabled: true, maxRunsPerDay: opts.maxRunsPerDay ?? 50,
      maxCostMicrosPerDay: opts.maxCostMicrosPerDay ?? 5_000_000 }, randomUUID());
    const target = await sessionFor(owner).saveTarget({ expectedRevision: 0, name: "Supplier portal",
      taskKind: "supplier_invoice_download", allowedOrigins: [site.origin], allowedPaths: opts.allowedPaths ?? ["/invoices"],
      assetPaths: [], signInPath: opts.signInPath ?? "/login", enabled: true,
      ...(opts.credentials === false ? {} : { secretRef }), attestation: ATTEST }, randomUUID());
    return {
      tenantId, owner, staff, targetId: target.result.id, site, store, runner, runnerWith, sessionFor, secretRef, secrets,
      requestRun: (extra: Record<string, unknown> = {}) =>
        sessionFor(owner).requestRun({ targetId: target.result.id, month: "2026-09", ...extra }, randomUUID()),
      claim: async () => { const c = await runner.claim(); expect(c).not.toBeNull(); return { runId: c!.runId, token: c!.leaseToken }; },
      wallet: () => base.service((tx) => getWallet(tx, tenantId)), run: (id: string) => runner.getRun(tenantId, id),
      events: (id: string) => base.rows<{
        seq: number; action: string; origin: string | null; path: string | null; model: string | null; cost_micros: string;
      }>("SELECT seq,action,origin,path,model,cost_micros::text FROM browser_run_events"
        + " WHERE tenant_id=$1 AND run_id=$2 ORDER BY seq", [tenantId, id]),
    };
  };
  return { ...base, config, closeSites: async () => { await Promise.all(sites.splice(0).map((s) => s.close())); }, world };
}
