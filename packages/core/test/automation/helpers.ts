// Shared Activepieces test harness and helpers (fake data only: Halden & Rowe).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll } from "vitest";
import { ActionError, type AutomationScope, type MemberRole } from "@zs/contracts";
import { asService, type ScopedDatabase, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture } from "@zs/db/testing";
import {
  createAutomationAdmin, createAutomationInbound, createNodeWebhookTransport, createPublicSession,
  createSession, createWebhookWorker, Unauthenticated, type EdgeDependencies, type WebhookTransport, type WebhookWorkerConfig,
} from "../../src/index.js";
import { manualClock } from "../delivery/helpers.js";

export const [KEY, OTHER_KEY] = [["test", "activepieces", "k".repeat(32)].join("-"), ["other", "activepieces", "q".repeat(32)].join("-")];
export const [START, DAY, HOUR] = [Date.parse("2026-10-19T08:00:00.000Z"), 86_400_000, 3_600_000];
export const errCode = (e: unknown) => (e instanceof ActionError ? e.code : e instanceof Unauthenticated ? "Unauthenticated" : String(e));
export const errReason = (e: unknown) => (e instanceof ActionError ? e.details.reason : undefined);
export const hookUrl = (path = randomUUID()) => `https://hooks.haldenrowe.example/api/v1/webhooks/${path}`;
export const contactProposal = (email = `lead-${randomUUID().slice(0, 8)}@haldenrowe.example`) =>
  ({ action: "contact.upsert", input: { displayName: "Rowan Halden", email } });
export async function waitFor(check: () => Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
  for (let t = 0; t < timeoutMs; t += 25) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${label}`);
}
export const watchedDb = (db: ScopedDatabase, watch: (sql: string) => Promise<void> | void): ScopedDatabase => ({
  ...db, tenant: (tid, work, opts) => db.tenant(tid, (tx) => work({
    query: (async (sql: string, p?: unknown[]) => { await watch(sql); return tx.query(sql as never, p as never); }) as Transaction["query"],
  }), opts),
});
export interface Tenant {
  tenantId: string; ownerId: string; staffId: string; resourceId: string;
  pageId: string; pipelineId: string; openStage: string; wonStage: string;
}

export async function createAutomationHarness() {
  const [database, clock] = [await createTestDatabase(), manualClock(START)];
  const fixture = await createTwoTenantFixture(database);
  const service = <T>(w: (tx: Transaction) => Promise<T>) => asService(database.servicePool, w);
  const rows = <T = Record<string, any>>(sql: string, p: unknown[] = []) => service(async (tx) => (await tx.query(sql, p)).rows as T[]);
  const exec = async (sql: string, p: unknown[] = []) => { await service((tx) => tx.query(sql, p)); };
  const addMember = async (tid: string, role: MemberRole) => {
    const uid = randomUUID();
    await exec("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
      [tid, randomUUID(), `${role}-${uid.slice(0, 8)}@haldenrowe.example`, uid, role, new Date(START)]);
    return uid;
  };
  const weekly = JSON.stringify([1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, windows: [{ startMinute: 0, endMinute: 1440 }] })));
  const setUp = async (tenantId: string): Promise<Tenant> => {
    const [resourceId, pageId, pipelineId, openStage, wonStage] = Array.from({ length: 5 }, randomUUID);
    await service(async (tx) => {
      await tx.query(`INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,
        buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
        VALUES ($1,$2,'UTC',$3::jsonb,'[]'::jsonb,60,60,0,0,0,43200)`, [tenantId, resourceId, weekly]);
      await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at) "
        + "VALUES ($1,$2,'Book',true,'v1',$3)", [tenantId, pageId, new Date(START)]);
      await tx.query("INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) VALUES ($1,$2,$3,0)",
        [tenantId, pageId, resourceId]);
      await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", [tenantId, pipelineId]);
      await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) "
        + "VALUES ($1,$2,$3,'New',0,'open'),($1,$4,$3,'Won',1,'won')", [tenantId, openStage, pipelineId, wonStage]);
    });
    return { tenantId, ownerId: await addMember(tenantId, "owner"), staffId: await addMember(tenantId, "staff"),
      resourceId: resourceId!, pageId: pageId!, pipelineId: pipelineId!, openStage: openStage!, wonStage: wonStage! };
  };
  const [a, b] = [await setUp(fixture.a.tenantId), await setUp(fixture.b.tenantId)];
  const deps = (): EdgeDependencies => ({ db: database.db, clock, generateId: randomUUID });
  const admin = (t: Tenant, actorId = t.ownerId, keys: { current: string; previous?: string } = { current: KEY },
    urlPolicy: { allowLoopback?: boolean } = { allowLoopback: true }) =>
    createAutomationAdmin(deps(), { keySecrets: keys, urlPolicy }, { tenantId: t.tenantId, actorId });
  const inbound = (keys: { current: string; previous?: string } = { current: KEY }, over: Partial<EdgeDependencies> = {}) =>
    createAutomationInbound({ ...deps(), ...over }, { keySecrets: keys });
  let slot = 0;

  return {
    database, fixture, clock, a, b, deps, admin, inbound, addMember, service, exec, rows,
    count: async (sql: string, p: unknown[] = []) => (await rows(sql, p)).length,
    session: (t: Tenant, actorId = t.ownerId) => createSession(deps(), { tenantId: t.tenantId, actorId }),
    worker: (over: Partial<WebhookWorkerConfig> = {},
      opts: { transport?: WebhookTransport; keys?: { current: string; previous?: string } } = {}) => createWebhookWorker({
      service, transport: opts.transport ?? createNodeWebhookTransport({ allowLoopback: true }),
      keys: opts.keys ?? { current: KEY }, clock, generateId: randomUUID,
      config: { workerId: `worker-${randomUUID().slice(0, 8)}`, leaseMs: 30_000, requestTimeoutMs: 2_000, maxAttempts: 3,
        backoffBaseMs: 1_000, backoffMaxMs: 60_000, allowLoopback: true, ...over },
    }),
    mint: async (scopes: AutomationScope[], t = a, extra: { name?: string; expiresInDays?: number | null; siteIds?: string[] } = {}) => {
      const { name = `Hub ${scopes.length}`, ...rest } = extra;
      const created = await admin(t).createToken({ name, scopes, ...rest }, randomUUID());
      return { ...created, principal: await inbound().authenticate(`Bearer ${created.secret}`) };
    },
    websiteRequest: async (t: Tenant, input: { email?: string; notes?: string } = {}) => {
      const startsAt = new Date(Math.ceil(clock.now().getTime() / HOUR) * HOUR + (24 + slot++) * HOUR).toISOString();
      const reply = await createPublicSession(deps(), { tenantId: t.tenantId, pageId: t.pageId }).request({
        resourceId: t.resourceId, startsAt, name: "Rowan Halden",
        email: input.email ?? `guest-${randomUUID().slice(0, 8)}@haldenrowe.example`,
        consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "",
        ...(input.notes === undefined ? {} : { notes: input.notes }),
      }, randomUUID());
      const row = (await rows<{ id: string }>("SELECT b.id FROM bookings b JOIN intake_items i ON i.tenant_id=b.tenant_id "
        + "AND i.id=b.intake_item_id WHERE i.tenant_id=$1 AND i.id=$2", [t.tenantId, reply.requestId]))[0];
      return { bookingId: row?.id ?? "" };
    },
    close: () => database.close(),
  };
}
export type AutomationHarness = Awaited<ReturnType<typeof createAutomationHarness>>;

export function useAutomationSuite(hooks?: { afterInit?: (h: AutomationHarness) => Promise<void>; afterAll?: () => Promise<void> }) {
  let h!: AutomationHarness;
  beforeAll(async () => { h = await createAutomationHarness(); await hooks?.afterInit?.(h); });
  afterAll(async () => { await hooks?.afterAll?.(); await h?.close(); });
  return {
    get h() { return h; }, get a() { return h.a; }, get b() { return h.b; },
    adminA: (actor?: string) => h.admin(h.a, actor), adminB: (actor?: string) => h.admin(h.b, actor),
    sessA: (actor?: string) => h.session(h.a, actor), sessB: (actor?: string) => h.session(h.b, actor),
    inb: (keys?: { current: string; previous?: string }, over?: Partial<EdgeDependencies>) => h.inbound(keys, over),
    mint: (scopes: AutomationScope[], t = h.a, extra?: { name?: string; expiresInDays?: number | null; siteIds?: string[] }) =>
      h.mint(scopes, t, extra),
    w: (over?: Partial<WebhookWorkerConfig>, opts?: { transport?: WebhookTransport; keys?: { current: string; previous?: string } }) =>
      h.worker(over, opts),
    adv: (ms: number) => h.clock.advance(ms), set: (ms: number) => h.clock.set(ms),
    rows: <T = Record<string, any>>(sql: string, p?: unknown[]) => h.rows<T>(sql, p),
    exec: (sql: string, p?: unknown[]) => h.exec(sql, p),
    count: (sql: string, p?: unknown[]) => h.count(sql, p),
    pool: <T = Record<string, any>>(sql: string, p?: unknown[]) => h.database.pool.query(sql, p).then((r) => r.rows as T[]),
  };
}
