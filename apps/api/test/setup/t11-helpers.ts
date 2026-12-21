import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import {
  apiErrorBodySchema, automationTokenWithSecretSchema, MESSAGE_SEND_REQUESTED, siteOutputSchema,
  sitePreviewSchema, siteReleaseDetailSchema, siteReleaseListSchema, siteReleaseResponseSchema,
  siteSyncResponseSchema, SUPPRESSION_RECORD_ACTION, type AutomationScope, type SiteObjectStore,
} from "@zs/contracts";
import { attachSiteHost, createMemorySiteStore, detachSiteHost, signTwilioRequest } from "@zs/core";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { serveSite } from "@zs/site-worker";
import {
  call, clock as defaultClock, createApiHarness, NOW, signedInMember, TWILIO_AUTH_TOKEN,
  TWILIO_WEBHOOK_BASE_URL, type ApiHarness, type MemberSetup, type TenantSetup,
} from "../helpers.js";

export { appOnDatabase, call, clock, createApiHarness, NOW, ORIGIN, SECRET, signedInMember } from "../helpers.js";
export type { ApiHarness, MemberSetup, TenantSetup } from "../helpers.js";
export const oc = (v: Record<string, unknown>) => expect.objectContaining(v);
export const sm = (v: string | RegExp) => expect.stringMatching(v);
export const UNAUTH_WEBHOOK = { error: { code: "Unauthorized", message: "Invalid webhook signature", details: {} } };
export const authHdr = (token: string) => ({ Authorization: `Bearer ${token}` });
export const errorOf = (res: { body: unknown }) => apiErrorBodySchema.parse(res.body).error;
export const shaHex = (d: Uint8Array | string) => createHash("sha256").update(d).digest("hex");
export const stripDigests = (b: unknown) => JSON.stringify(b).replace(/[0-9a-f]{64}/g, "<digest>");
export const newSid = (p = "SM") => `${p}${randomBytes(16).toString("hex")}`;
export const formParams = (f: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(f).filter((e): e is [string, string] => e[1] !== undefined));
export const svc = (h: ApiHarness, sql: string, params: unknown[] = []) => h.fixture.service((tx) => tx.query(sql, params));
export const rows = async <T = Record<string, unknown>>(h: ApiHarness, sql: string, params: unknown[] = []) =>
  (await svc(h, sql, params)).rows as T[];
export const tenantRows = <T = Record<string, unknown>>(h: ApiHarness, tid: string, sql: string, params: unknown[] = []) =>
  h.database.db.tenant(tid, async (tx) => (await tx.query(sql, params)).rows as T[]);
export const countRows = async (h: ApiHarness, table: string, where = "", params: unknown[] = []) =>
  Number((await rows<{ n: string }>(h, `SELECT count(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`, params))[0]!.n);

export function useHarness(
  opts?: Parameters<typeof createApiHarness>[0], setup?: (h: ApiHarness) => Promise<void>, timeout?: number,
) {
  let h!: ApiHarness;
  beforeAll(async () => { h = await createApiHarness(opts); if (setup) await setup(h); }, timeout);
  afterAll(async () => { await h?.close(); });
  return () => h;
}
export function useDb(setup?: (db: TestDatabase) => Promise<void>, timeout?: number) {
  let db!: TestDatabase;
  beforeAll(async () => { db = await createTestDatabase(); if (setup) await setup(db); }, timeout);
  afterAll(async () => { await db?.close(); });
  return () => db;
}
export function manualClock(iso = NOW) {
  let ms = Date.parse(iso);
  return { clock: { now: () => new Date(ms) }, advance: (d: number) => { ms += d; }, set: (v: number) => { ms = v; }, now: () => ms };
}
export function expectErr(res: { status: number; body: unknown }, status: number, code?: string, reason?: string) {
  expect(res.status).toBe(status);
  const err = errorOf(res);
  if (code) expect(err.code).toBe(code);
  if (reason) expect(err.details).toMatchObject({ reason });
  return err;
}
export function catchMessage(fn: () => unknown): string {
  try { fn(); } catch (e) { return (e as Error).message; }
  throw new Error("expected function to throw");
}
export async function readRes(res: Response) {
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text ? (JSON.parse(text) as unknown) : null };
}
export async function withHarness<T>(opts: Parameters<typeof createApiHarness>[0], fn: (h: ApiHarness) => Promise<T>): Promise<T> {
  const h = await createApiHarness(opts);
  try { return await fn(h); } finally { await h.close(); }
}
export async function withTempDb<T>(fn: (db: TestDatabase) => Promise<T>): Promise<T> {
  const db = await createTestDatabase();
  try { return await fn(db); } finally { await db.close(); }
}
export async function withTmpDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
export const ipSeq = (prefix = "198.51.100", start = 1) => { let n = start; return () => `${prefix}.${((n++) % 250) + 1}`; };
export const phoneSeq = (prefix = "+155555501", start = 2) => { let n = start; return () => `${prefix}${String(n++).padStart(2, "0")}`; };
export function png(size = 64): Uint8Array {
  const out = new Uint8Array(size);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8]);
  if (size > 24) out.set(randomBytes(size - 24), 24);
  return out;
}
export async function freshTenant(h: ApiHarness, name: string): Promise<{ tenantId: string; owner: MemberSetup }> {
  const tenantId = randomUUID();
  await svc(h, "INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [tenantId, name]);
  return { tenantId, owner: await signedInMember(h.database, h.fixture, tenantId, "owner") };
}
export const listSuppressions = (h: ApiHarness, tid: string) =>
  rows<{ channel: string; address: string; reason: string; source: string }>(
    h, "SELECT channel::text AS channel, address, reason, source FROM suppressions WHERE tenant_id=$1 ORDER BY address", [tid]);
export const supOf = async (h: ApiHarness, tid: string, addr: string) =>
  (await listSuppressions(h, tid)).filter((r) => r.address === addr);
export const seedSuppression = (h: ApiHarness, tid: string, addr: string, reason: string, source = "test:seed") =>
  svc(h, "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'sms',$2,$3,$4,$5)",
    [tid, addr, reason, source, NOW]);
export const countActions = (h: ApiHarness, tid: string, opts: { type?: string; key?: string } = {}) => {
  const [col, val] = opts.key !== undefined ? ["idempotency_key", opts.key] : ["action_type", opts.type ?? SUPPRESSION_RECORD_ACTION];
  return countRows(h, "actions", `tenant_id=$1 AND ${col}=$2`, [tid, val]);
};

export interface SeedDeliveryOpts {
  channel?: "email" | "sms" | undefined; address?: string | null | undefined; provider?: string | undefined;
  providerMessageId?: string | null | undefined; recorded?: boolean | undefined; reuseContact?: boolean | undefined;
  keyPrefix?: string | undefined; body?: string | undefined;
}
export async function seedDelivery(h: ApiHarness, t: TenantSetup, opts: SeedDeliveryOpts = {}) {
  const ch = opts.channel ?? "email";
  const addr = opts.address !== undefined ? opts.address
    : ch === "sms" ? `+155555501${String(Math.floor(Math.random() * 90) + 10)}` : `guest-${randomUUID().slice(0, 8)}@haldenrowe.example`;
  const [rec, prov] = [opts.recorded ?? true, opts.provider ?? (ch === "sms" ? "twilio" : "resend")];
  const genId = ch === "sms" || opts.keyPrefix === "zsd" ? newSid() : randomUUID();
  const msgId = opts.providerMessageId === undefined ? genId : opts.providerMessageId;
  const [unc, ids] = [!rec || msgId === null, { c: randomUUID(), a: randomUUID(), o: randomUUID(), d: randomUUID(), m: randomUUID() }];
  await h.fixture.service(async (tx) => {
    const email = ch === "email" ? (addr ?? `guest-${ids.c.slice(0, 8)}@haldenrowe.example`) : null;
    await tx.query(
      `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
       VALUES ($1,$2,'Halden Guest',$3,$4,$5,$5)${opts.reuseContact ? " ON CONFLICT DO NOTHING" : ""}`,
      [t.tenantId, ids.c, email, ch === "sms" ? addr : null, NOW]);
    const cid = opts.reuseContact ? (await tx.query<{ id: string }>(
      "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND (e164_phone=$2 OR normalized_email=$2)",
      [t.tenantId, addr])).rows[0]!.id : ids.c;
    await tx.query(
      `INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
       VALUES ($1,$2,$3,'test.message.send','{}'::jsonb,'{}'::jsonb,$4,'{}'::jsonb,$5)`,
      [t.tenantId, ids.a, t.actorId, `send:${ids.m}`, NOW]);
    await tx.query(
      "INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at,processed_at) VALUES ($1,$2,$3,$4,'{}'::jsonb,$5,$5)",
      [t.tenantId, ids.o, ids.a, MESSAGE_SEND_REQUESTED, NOW]);
    await tx.query(
      `INSERT INTO message_deliveries (tenant_id,id,outbox_id,message_id,channel,contact_id,action_id,subject,body,status,
         next_attempt_at,first_attempt_at,attempts,idempotency_key,recipient_address,provider,provider_message_id,
         outcome_unknown,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5::crm_consent_channel,$6,$7,$8,$9,$10,$11,$11,1,$12,$13,$14,$15,$16,$11,$11)`,
      [t.tenantId, ids.d, ids.o, ids.m, ch, cid, ids.a, ch === "email" ? "Your booking" : null, opts.body ?? "Thanks for booking.",
        unc ? "uncertain" : "sent", NOW, `${opts.keyPrefix ?? "delivery"}:${ids.d}`, addr, prov, rec ? msgId : null, unc]);
  });
  return { tenantId: t.tenantId, deliveryId: ids.d, address: addr, messageId: msgId ?? genId };
}

export async function injectFailTrigger(
  pool: ApiHarness["database"]["pool"], table: string, col: string, val: string, sqlstate: string,
) {
  const n = `fail_${randomBytes(4).toString("hex")}`;
  await pool.query(`CREATE FUNCTION public.${n}() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN IF NEW.${col} = '${val}' THEN RAISE EXCEPTION 'injected' USING ERRCODE = '${sqlstate}'; END IF; RETURN NEW; END $f$`);
  await pool.query(`CREATE TRIGGER ${n} BEFORE INSERT OR UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.${n}()`);
  return async () => { await pool.query(`DROP TRIGGER ${n} ON public.${table}`); await pool.query(`DROP FUNCTION public.${n}()`); };
}

export interface TwilioPostOpts {
  token?: string; signedUrl?: string; signedParams?: URLSearchParams; unsigned?: boolean;
  headers?: Record<string, string>; requestUrl?: string; body?: string; app?: ApiHarness["app"];
}
export async function twilioPost(h: ApiHarness, path: string, params: URLSearchParams, opts: TwilioPostOpts = {}) {
  const sig = signTwilioRequest(
    opts.token ?? TWILIO_AUTH_TOKEN, opts.signedUrl ?? TWILIO_WEBHOOK_BASE_URL + path, opts.signedParams ?? params);
  const hdrs = {
    "Content-Type": "application/x-www-form-urlencoded", ...(opts.unsigned ? {} : { "X-Twilio-Signature": sig }), ...opts.headers,
  };
  const res = await (opts.app ?? h.app).request(opts.requestUrl ?? path,
    { method: "POST", headers: hdrs, body: opts.body ?? params.toString() });
  return { status: res.status, headers: res.headers, contentType: res.headers.get("content-type"), text: await res.text() };
}
export const seedSmsNumbers = (h: ApiHarness, numA: string, numB?: string, helpA: string | null = null) =>
  svc(h, numB
    ? "INSERT INTO sms_numbers (tenant_id,phone_number,help_reply,created_at,updated_at) VALUES ($1,$2,$3,$5,$5),($4,$6,NULL,$5,$5)"
    : "INSERT INTO sms_numbers (tenant_id,phone_number,help_reply,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)",
  numB ? [h.a.tenantId, numA, helpA, h.b.tenantId, NOW, numB] : [h.a.tenantId, numA, helpA, NOW]);

export function createSwitchableStore() {
  const memory = createMemorySiteStore();
  const flags = { down: false, pointerWritesFail: false, pointerReadsHang: false, manifestConflict: false };
  const check = () => { if (flags.down) throw new Error("R2 answered 500"); };
  const store: SiteObjectStore = {
    get: async (k) => (check(), flags.pointerReadsHang && k.startsWith("hosts/") ? new Promise(() => undefined) : memory.get(k)),
    head: async (k) => (check(), memory.head(k)),
    delete: async (k) => (check(), memory.delete(k)),
    put: async (k, b, o) => {
      check();
      if (flags.pointerWritesFail && k.startsWith("hosts/")) throw new Error("R2 put failed with status 500");
      return flags.manifestConflict && k.endsWith("/manifest.json") ? null : memory.put(k, b, o);
    },
  };
  return { memory, store, flags,
    reset: () => Object.assign(flags, { down: false, pointerWritesFail: false, pointerReadsHang: false, manifestConflict: false }) };
}

export const plainSpec = (title: string, sections: { heading: string; body: string }[] = []) => ({ kind: "plain", title, sections });
export const siteHostName = () => `site-${randomUUID().slice(0, 8)}.example.com`;
export function createSiteOps(getH: () => ApiHarness, store?: SiteObjectStore, clock: { now(): Date } = defaultClock) {
  const h = () => getH();
  const createSite = async (t: TenantSetup, name = "Main site", token = t.token) => {
    const res = await call(h().app, "POST", "/v1/sites", { token, key: randomUUID(), body: { name } });
    expect(res.status).toBe(201);
    return siteOutputSchema.parse(res.body).result;
  };
  const mint = async (scopes: AutomationScope[], siteIds: string[], t: TenantSetup = h().a) => {
    const body = { name: "Site agent", scopes, ...(scopes.includes("sites:publish") ? { siteIds } : {}) };
    const res = await call(h().app, "POST", "/v1/integrations/activepieces/tokens", { token: t.token, key: randomUUID(), body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const out = automationTokenWithSecretSchema.parse(res.body);
    return { ...out, revoke: () => call(h().app, "POST", `/v1/integrations/activepieces/tokens/${out.token.id}/revoke`,
      { token: t.token, key: randomUUID(), body: {} }) };
  };
  const publish = (t: Pick<TenantSetup, "token">, siteId: string, spec: unknown, key = randomUUID(), base?: string | null) =>
    call(h().app, "POST", `/v1/sites/${siteId}/releases`,
      { token: t.token, key, body: base === undefined ? { spec } : { spec, expectedCurrentReleaseId: base } });
  const published = async (t: TenantSetup, siteId: string, title: string, sections: { heading: string; body: string }[] = []) => {
    const res = await publish(t, siteId, plainSpec(title, sections));
    expect(res.status).toBe(201);
    return siteReleaseResponseSchema.parse(res.body);
  };
  const activate = (t: TenantSetup, siteId: string, releaseId: string, expectedCurrentReleaseId: string | null) =>
    call(h().app, "POST", `/v1/sites/${siteId}/releases/${releaseId}/activate`,
      { token: t.token, key: randomUUID(), body: { expectedCurrentReleaseId } });
  const getSite = async (t: Pick<TenantSetup, "token">, siteId: string) =>
    siteOutputSchema.shape.result.parse((await call(h().app, "GET", `/v1/sites/${siteId}`, { token: t.token })).body);
  const preview = async (t: Pick<TenantSetup, "token">, siteId: string, spec: unknown) =>
    sitePreviewSchema.parse((await call(h().app, "POST", `/v1/sites/${siteId}/preview`, { token: t.token, body: { spec } })).body);
  const sync = async (t: Pick<TenantSetup, "token">, siteId: string) =>
    siteSyncResponseSchema.parse((await call(h().app, "POST", `/v1/sites/${siteId}/sync`, { token: t.token })).body);
  const listReleases = async (t: TenantSetup, siteId: string) =>
    siteReleaseListSchema.parse((await call(h().app, "GET", `/v1/sites/${siteId}/releases`, { token: t.token })).body).items;
  const releaseDetail = async (t: Pick<TenantSetup, "token">, siteId: string, releaseId: string) =>
    siteReleaseDetailSchema.parse((await call(h().app, "GET", `/v1/sites/${siteId}/releases/${releaseId}`, { token: t.token })).body);
  const attach = (t: TenantSetup, siteId: string, host: string) =>
    h().fixture.service((tx) => attachSiteHost(tx, { tenantId: t.tenantId, siteId, host }, clock.now()));
  const detach = async (t: TenantSetup, siteId: string, host: string) => {
    const out = await h().fixture.service((tx) => detachSiteHost(tx, { tenantId: t.tenantId, siteId, host }));
    expect(out).not.toBeNull();
    return out!;
  };
  const visit = async (host: string, path = "/") => {
    const res = await serveSite(new Request(`https://${host}${path}`), store!);
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return { createSite, mint, publish, published, activate, getSite, preview, sync, listReleases, releaseDetail, attach, detach, visit };
}
