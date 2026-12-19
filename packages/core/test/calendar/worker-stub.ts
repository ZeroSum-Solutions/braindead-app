// In-memory GoogleClient and shared Postgres harness for calendar worker tests (G-6..G-10).
import { randomUUID } from "node:crypto";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import {
  createCalendarWorker, generateSealKeyPair, GoogleRequestFailed, parseSealPrivateKey, parseSealPublicKey, sealRefreshToken,
  type CalendarWorkerConfig, type CalendarWorkerReport, type GoogleClient, type GoogleEvent,
  type GoogleEventPage, type ListEventsQuery,
} from "../../src/index.js";
import { allDayWeekly, insertResource } from "../booking/harness.js";

export const START = Date.parse("2026-10-20T09:00:00.000Z"), CHANNEL_SECRET = "channel-test-secret-0123456789abcdef";
export const WEBHOOK_URL = "https://api.haldenrowe.example/webhooks/google/calendar", CHANNEL_TTL_MS = 7 * 86_400_000;
export const manualClock = (start = START) => {
  let at = start;
  return { now: () => new Date(at), advance(ms: number) { at += ms; }, set(instant: number) { at = instant; } };
};
export type ManualClock = ReturnType<typeof manualClock>;
type Method = keyof GoogleClient;
type Account = { refreshToken: string; revoked: boolean; version: number; validFrom: number;
  events: Map<string, { event: GoogleEvent; version: number }> };
type Chan = { channelId: string; resourceId: string; address: string; token: string; expiresAt: number; stopped: boolean };
export const fakeRefreshToken = () => ["stub", "refresh", randomUUID().slice(0, 8)].join("-");

export function stubGoogle(clock: ManualClock, opts: { pageSize?: number; delayMs?: number } = {}) {
  const accounts = new Map<string, Account>(), access = new Map<string, Account>(), chans = new Map<string, Chan>();
  const fails = new Map<Method, Array<GoogleRequestFailed | ((...args: unknown[]) => Promise<void> | void)>>();
  const calls: Array<{ method: Method; args: unknown[] }> = [];
  let seq = 0, pageSize = opts.pageSize ?? 250;
  async function enter(method: Method, args: unknown[]) {
    calls.push({ method, args });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    const next = fails.get(method)?.shift();
    if (next instanceof GoogleRequestFailed) throw next;
    if (next) await next(...args);
  }
  const byAt = (tok: string) => {
    const a = access.get(tok); if (!a || a.revoked) throw new GoogleRequestFailed("google_401_authError", false, 401); return a;
  };
  const bump = (a: Account, event: GoogleEvent) => { a.version += 1; a.events.set(event.id, { event, version: a.version }); };
  const client: GoogleClient = {
    authorizeUrl: () => "https://accounts.google.test/o/oauth2/v2/auth",
    exchangeCode: async () => { throw new GoogleRequestFailed("not_in_worker", false); },
    async refreshAccessToken(rt, ro) {
      await enter("refreshAccessToken", [rt, ro]);
      const a = accounts.get(rt); if (!a || a.revoked) throw new GoogleRequestFailed("invalid_grant", false, 400);
      const token = `stub-access-${++seq}`; access.set(token, a); return { accessToken: token, expiresInSeconds: 3600 };
    },
    async revoke(tok, ro) { await enter("revoke", [tok, ro]); const a = accounts.get(tok); if (a) a.revoked = true; },
    async listEvents(at, q: ListEventsQuery, ro): Promise<GoogleEventPage> {
      await enter("listEvents", [at, q, ro]); const a = byAt(at); let items: GoogleEvent[];
      if ("syncToken" in q) {
        const since = Number(q.syncToken.replace(/^sync-/, ""));
        if (!Number.isFinite(since) || since < a.validFrom) throw new GoogleRequestFailed("sync_token_expired", false, 410);
        items = [...a.events.values()].filter((s) => s.version > since).map((s) => s.event);
      } else {
        const min = Date.parse(q.timeMin), max = Date.parse(q.timeMax);
        items = [...a.events.values()].map((s) => s.event).filter((e) => {
          if (e.status === "cancelled") return false;
          const st = Date.parse(e.start?.dateTime ?? `${e.start?.date}T00:00:00Z`);
          const en = Date.parse(e.end?.dateTime ?? `${e.end?.date}T00:00:00Z`);
          return !(en <= min || st >= max) || Number.isNaN(st) || Number.isNaN(en);
        });
      }
      const off = q.pageToken ? Number(q.pageToken.replace(/^page-/, "")) : 0, more = off + pageSize < items.length;
      return { items: items.slice(off, off + pageSize), nextPageToken: more ? `page-${off + pageSize}` : null,
        nextSyncToken: more ? null : `sync-${a.version}` };
    },
    async insertEvent(at, cid, ev, ro) {
      await enter("insertEvent", [at, cid, ev, ro]); const a = byAt(at); if (a.events.has(ev.id)) return "exists";
      bump(a, { id: ev.id, status: "confirmed", transparency: "opaque", start: { dateTime: ev.start },
        end: { dateTime: ev.end }, extendedProperties: { private: { ...ev.privateProperties } } });
      return "created";
    },
    async watch(at, inp, ro) {
      await enter("watch", [at, inp, ro]); byAt(at);
      const ch = { ...inp, resourceId: `stub-resource-${++seq}`, expiresAt: clock.now().getTime() + CHANNEL_TTL_MS, stopped: false };
      chans.set(inp.channelId, ch); return { resourceId: ch.resourceId, expiresAt: ch.expiresAt };
    },
    async stopChannel(at, inp, ro) {
      await enter("stopChannel", [at, inp, ro]); byAt(at);
      const ch = chans.get(inp.channelId); if (ch && ch.resourceId === inp.resourceId) ch.stopped = true;
    },
  };
  return {
    client, calls, channels: chans,
    account(rt = fakeRefreshToken()) {
      accounts.set(rt, { refreshToken: rt, revoked: false, version: 0, validFrom: 0, events: new Map() }); return rt;
    },
    put: (rt: string, ev: GoogleEvent) => bump(accounts.get(rt)!, ev),
    cancel: (rt: string, id: string) => bump(accounts.get(rt)!, { id, status: "cancelled" }),
    forget: (rt: string, id: string) => { accounts.get(rt)!.events.delete(id); },
    expireSyncTokens(rt: string) { const a = accounts.get(rt)!; a.validFrom = a.version + 1; },
    revokeGrant(rt: string) { accounts.get(rt)!.revoked = true; },
    isRevoked: (rt: string) => accounts.get(rt)!.revoked,
    events: (rt: string) => [...accounts.get(rt)!.events.values()].map((s) => s.event),
    fail(m: Method, ...e: Array<GoogleRequestFailed | ((...args: unknown[]) => Promise<void> | void)>) {
      fails.set(m, [...(fails.get(m) ?? []), ...e]);
    },
    count: (m: Method) => calls.filter((e) => e.method === m).length,
    of: (m: Method) => calls.filter((e) => e.method === m).map((e) => e.args),
    reset() { calls.length = 0; fails.clear(); },
  };
}
export type StubGoogle = ReturnType<typeof stubGoogle>;
export interface Resource { tenantId: string; id: string; timeZone: string }

export async function createCalendarHarness() {
  const database: TestDatabase = await createTestDatabase(), keys = generateSealKeyPair();
  const publicKey = parseSealPublicKey(keys.publicKey), privateKey = parseSealPrivateKey(keys.privateKey);
  const service = <T>(work: (tx: Transaction) => Promise<T>) => asService(database.servicePool, work);
  const rows = async <T = Record<string, any>>(sql: string, p: unknown[] = []) =>
    service(async (tx) => (await tx.query(sql, p)).rows as T[]);
  return {
    database, service, rows, publicKey, privateKey,
    worker(g: { client: GoogleClient } | GoogleClient, clock: ManualClock, cfg: Partial<CalendarWorkerConfig> = {},
      rep?: CalendarWorkerReport[]) {
      return createCalendarWorker({ service, google: "client" in g ? g.client : g, clock, generateId: randomUUID,
        config: { privateKey, channelSecret: CHANNEL_SECRET, ...cfg }, ...(rep ? { report: (e) => { rep.push(e); } } : {}) });
    },
    retireAll: () => service(async (tx) => {
      await tx.query("UPDATE calendar_connections SET status='reauthorize', lease_until=NULL WHERE status IN ('active','disconnecting')");
      await tx.query("UPDATE calendar_pushes SET status='failed', last_error='test_reset', lease_until=NULL WHERE status='pending'");
      await tx.query("UPDATE calendar_push_notifications SET processed_at=$1 WHERE processed_at IS NULL", [new Date(START)]);
    }),
    async tenant() {
      const id = randomUUID(); await service((tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Halden & Rowe')", [id]));
      return id;
    },
    async resource(tenantId: string, timeZone = "UTC"): Promise<Resource> {
      const id = randomUUID();
      await service((tx) => insertResource(tx, { tenantId, id, timeZone, weekly: allDayWeekly(), overrides: [],
        slotLengthMinutes: 30, slotStepMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
        minimumNoticeMinutes: 0, bookingHorizonMinutes: 525600 }));
      return { tenantId, id, timeZone };
    },
    async connection(res: Resource, rt: string, at: number, ov: { sealFor?: string; status?: string; email?: string | null } = {}) {
      const id = randomUUID(), sealed = sealRefreshToken(publicKey, { tenantId: res.tenantId, connectionId: ov.sealFor ?? id }, rt);
      await service((tx) => tx.query("INSERT INTO calendar_connections (tenant_id,id,resource_id,calendar_id,account_email,status," +
        "refresh_token_sealed,scope,created_by,next_sync_at,created_at,updated_at) " +
        "VALUES ($1,$2,$3,'primary',$8,$4,$5,'openid email calendar.events',$6,$7,$7,$7)",
      [res.tenantId, id, res.id, ov.status ?? "active", sealed, randomUUID(), new Date(at),
        ov.email === undefined ? `owner+${id.slice(0, 8)}@haldenrowe.example` : ov.email]));
      return id;
    },
    async booking(res: Resource, startsAt: string, minutes = 30) {
      const id = randomUUID(), endsAt = new Date(Date.parse(startsAt) + minutes * 60_000).toISOString();
      await service((tx) => tx.query("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at," +
        "occupied_ends_at,buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,'confirmed',$6)",
      [res.tenantId, id, res.id, startsAt, endsAt, new Date(START)]));
      return id;
    },
    disconnect: (tid: string, id: string, at: Date) => database.db.tenant(tid, (tx) => tx.query(
      "UPDATE calendar_connections SET status='disconnecting', updated_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, id, at])),
    notify: (ch: string, num: number, st: string, at: number) => database.db.platform!((tx) => tx.query(
      "INSERT INTO calendar_push_notifications (channel_id,message_number,resource_state,received_at) VALUES ($1,$2,$3,$4)",
      [ch, num, st, new Date(at)])),
    blocks: (tid: string, cid?: string) => rows<{ id: string; resource_id: string; external_id: string | null; connection_id: string | null;
      source: string; starts_at: Date; ends_at: Date }>("SELECT id, resource_id, external_id, connection_id, source, starts_at, ends_at " +
      "FROM booking_external_blocks WHERE tenant_id=$1 AND ($2::uuid IS NULL OR connection_id=$2) ORDER BY starts_at, external_id",
    [tid, cid ?? null]),
    connectionRow: async (tid: string, id: string) =>
      (await rows("SELECT * FROM calendar_connections WHERE tenant_id=$1 AND id=$2", [tid, id]))[0]!,
    push: async (tid: string, bid: string) =>
      (await rows("SELECT * FROM calendar_pushes WHERE tenant_id=$1 AND booking_id=$2", [tid, bid]))[0] as Record<string, any>,
    close: () => database.close(),
  };
}
export type CalendarHarness = Awaited<ReturnType<typeof createCalendarHarness>>;
