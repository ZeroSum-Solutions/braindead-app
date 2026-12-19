// M5 Google Calendar worker (google-calendar.md G-6..G-10). Service role; tenant_id everywhere.
// `lease_until` doubles as lease token; block writes and disconnects take B-21 lock first.
import { KeyObject } from "node:crypto";
import { z } from "zod";
import { ValidationFailed } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { readClock } from "../booking/slots.js";
import { parseWorkerConfig, runWithDeadline } from "../delivery/http.js";
import { backoffMs } from "../delivery/policy.js";
import { busySpan, type BusySpan } from "./busy.js";
import { channelToken } from "./oauth-state.js";
import { openRefreshToken } from "./seal.js";
import { GoogleRequestFailed, type GoogleClient, type GoogleEvent, type GoogleEventPage, type ListEventsQuery } from "./types.js";

const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const dur = (def: number) => z.number().int().positive().max(366 * DAY).default(def);
const cnt = (max: number, def: number) => z.number().int().min(1).max(max).default(def);

export const calendarWorkerConfigSchema = z.strictObject({
  privateKey: z.custom<KeyObject>(
    (v) => v instanceof KeyObject && v.type === "private" && v.asymmetricKeyType === "x25519",
    "privateKey must be an X25519 private key"),
  channelSecret: z.string().min(16),
  webhookUrl: z.url({ protocol: /^https$/ }).optional(),
  eventTitle: z.string().trim().min(1).max(200).default("Booked"),
  pollIntervalMs: dur(15 * MINUTE), fullSyncIntervalMs: dur(7 * DAY), leaseMs: dur(2 * MINUTE),
  claimLimit: cnt(100, 5), pushLimit: cnt(500, 20), pushMaxAttempts: cnt(100, 8),
  channelRenewBeforeMs: dur(DAY), requestTimeoutMs: dur(10_000), retryBaseMs: dur(MINUTE), retryMaxMs: dur(HOUR),
  maxPages: cnt(100, 20), notificationLimit: cnt(10_000, 1000),
}).refine((c) => c.requestTimeoutMs * 2 <= c.leaseMs, "requestTimeoutMs must be at most half of leaseMs")
  .refine((c) => c.retryBaseMs <= c.retryMaxMs, "retryBaseMs must not exceed retryMaxMs");
export type CalendarWorkerConfig = z.input<typeof calendarWorkerConfigSchema>;

export type CalendarWorkerReport =
  | { readonly kind: "synced"; readonly tenantId: string; readonly connectionId: string;
      readonly mode: "full" | "incremental"; readonly events: number; readonly complete: boolean }
  | { readonly kind: "sync_failed" | "reauthorize" | "disconnect_retry" | "channel_failed";
      readonly tenantId: string; readonly connectionId: string; readonly code: string }
  | { readonly kind: "disconnected"; readonly tenantId: string; readonly connectionId: string; readonly revoke: string }
  | { readonly kind: "push_failed"; readonly tenantId: string; readonly connectionId: string;
      readonly bookingId: string; readonly code: string; readonly final: boolean }
  | { readonly kind: "lost_lease"; readonly tenantId: string; readonly connectionId: string; readonly bookingId?: string }
  | { readonly kind: "deadline_reached"; readonly tenantId: string; readonly connectionId: string }
  | { readonly kind: "step_failed"; readonly step: StepName;
      readonly tenantId?: string; readonly connectionId?: string; readonly error: string };
type StepName = "notifications" | "disconnects" | "sync" | "pushes";
export interface CalendarWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly google: GoogleClient;
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly config: CalendarWorkerConfig;
  readonly report?: (event: CalendarWorkerReport) => void;
}
const COUNT_KEYS = [
  "notifications", "markedDue", "disconnected", "disconnectRetries", "synced", "syncFailed", "reauthorized",
  "lostLeases", "deadlineStops", "channelsOpened", "channelsStopped", "channelFailures",
  "pushesQueued", "pushed", "pushRetries", "pushesFailed", "stepsFailed",
] as const;
export type CalendarRunCounts = Record<(typeof COUNT_KEYS)[number], number>;
const emptyCounts = () => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as CalendarRunCounts;

/** B-21 resource advisory lock shared with booking.create. */
export const lockBookingResource = async (tx: Transaction, tenantId: string, resourceId: string): Promise<void> => {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('booking-resource:' || $1::uuid::text || ':' || $2::uuid::text, 0))",
    [tenantId, resourceId]);
};

const codeText = (code: string) => code.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 200) || "unknown";
const GRANT_GONE = new Set(["invalid_grant", "token_unreadable"]);
class LostLease extends Error { constructor() { super("Lease lost"); this.name = "LostLease"; } }
class DeadlineReached extends Error { constructor() { super("Run deadline reached"); this.name = "DeadlineReached"; } }

interface ConnectionRow {
  tenant_id: string; id: string; resource_id: string; calendar_id: string; refresh_token_sealed: string | null;
  sync_token: string | null; last_full_sync_at: Date | null; last_synced_at: Date | null; created_at: Date;
  updated_at: Date; next_sync_at: Date; lease_until: Date; channel_id: string | null;
  channel_resource_id: string | null; channel_expires_at: Date | null; time_zone: string;
}
interface PushRow {
  tenant_id: string; connection_id: string; booking_id: string; resource_id: string; google_event_id: string;
  attempts: number; lease_until: Date; starts_at: Date; ends_at: Date; calendar_id: string;
  refresh_token_sealed: string | null;
}
interface Listing {
  readonly mode: "full" | "incremental"; readonly events: GoogleEvent[]; readonly nextSyncToken: string | null;
  readonly complete: boolean; readonly window: { readonly start: number; readonly end: number } | null;
  readonly near?: Listing;
}
type Tokens = Map<string, Promise<string>>;

export function createCalendarWorker(deps: CalendarWorkerDeps) {
  const cfg = parseWorkerConfig(calendarWorkerConfigSchema, deps.config, "calendar", ValidationFailed);
  const svc = deps.service;
  const nowMs = () => readClock(deps.clock);
  const dt = (ms: number) => new Date(ms);
  const report = (ev: CalendarWorkerReport) => { try { deps.report?.(ev); } catch { /* ignore */ } };
  const errMsg = (err: unknown) => codeText(err instanceof Error ? err.message : "error");
  const past = (dl?: Date) => dl !== undefined && nowMs() >= dl.getTime();
  const retryDelay = (since: Date | null, at: number) =>
    Math.min(cfg.retryMaxMs, Math.max(cfg.retryBaseMs, since ? at - since.getTime() : 0));
  const classify = (err: unknown) =>
    err instanceof GoogleRequestFailed ? { code: codeText(err.code), retry: err.retry }
      : err instanceof DeadlineReached ? { code: "run_deadline", retry: true }
      : { code: "worker_error", retry: true };
  const lostLease = (counts: CalendarRunCounts, tenantId: string, connectionId: string, bookingId?: string) => {
    counts.lostLeases += 1;
    report({ kind: "lost_lease", tenantId, connectionId, ...(bookingId ? { bookingId } : {}) });
  };
  const call = <T>(work: (signal: AbortSignal) => Promise<T>, dl?: Date): Promise<T> => {
    const left = dl === undefined ? Infinity : dl.getTime() - nowMs();
    if (left <= 0) return Promise.reject(new DeadlineReached());
    const cut = left < cfg.requestTimeoutMs;
    return runWithDeadline(cut ? left : cfg.requestTimeoutMs, work,
      () => { throw cut ? new DeadlineReached() : new GoogleRequestFailed("google_timeout", true); },
      (err) => { throw err instanceof GoogleRequestFailed ? err : new GoogleRequestFailed("google_client_error", true); });
  };
  const rtOf = (r: Pick<ConnectionRow, "tenant_id" | "id" | "refresh_token_sealed">) =>
    r.refresh_token_sealed === null ? null
      : openRefreshToken(cfg.privateKey, { tenantId: r.tenant_id, connectionId: r.id }, r.refresh_token_sealed);
  const accessToken = (tokens: Tokens, r: Pick<ConnectionRow, "tenant_id" | "id" | "refresh_token_sealed">, dl?: Date) => {
    const key = `${r.tenant_id}:${r.id}`;
    let found = tokens.get(key);
    if (!found) {
      const rt = rtOf(r);
      found = rt === null ? Promise.reject(new GoogleRequestFailed("token_unreadable", false))
        : call((s) => deps.google.refreshAccessToken(rt, { signal: s }), dl).then((g) => g.accessToken);
      found.catch(() => undefined);
      tokens.set(key, found);
    }
    return found;
  };
  const markReauth = async (tenantId: string, connectionId: string, code: string, lease: Date | null) => {
    const res = await svc((tx) => tx.query(
      `UPDATE calendar_connections SET status='reauthorize', last_error=$3, updated_at=$4,
         lease_until=CASE WHEN lease_until IS NOT DISTINCT FROM $5::timestamptz THEN NULL ELSE lease_until END
        WHERE tenant_id=$1 AND id=$2 AND status='active'`, [tenantId, connectionId, code, dt(nowMs()), lease]));
    if (res.rowCount === 1) report({ kind: "reauthorize", tenantId, connectionId, code });
    return res.rowCount === 1;
  };
  const claimConns = (where: string, order: string, extraFrom: string, extraWhere: string, returning: string) =>
    svc(async (tx) => {
      const at = nowMs();
      return (await tx.query<ConnectionRow>(
        `WITH due AS (SELECT tenant_id, id FROM calendar_connections
           WHERE ${where} AND (lease_until IS NULL OR lease_until <= $1)
           ORDER BY ${order}, tenant_id, id LIMIT $2 FOR UPDATE SKIP LOCKED)
         UPDATE calendar_connections c SET lease_until=$3 FROM due${extraFrom}
          WHERE c.tenant_id=due.tenant_id AND c.id=due.id${extraWhere} RETURNING ${returning}`,
        [dt(at), cfg.claimLimit, dt(at + cfg.leaseMs)])).rows;
    });
  const updateByLease = (r: ConnectionRow, lease: Date, setSql: string, params: unknown[], extraWhere = "") =>
    svc((tx) => tx.query(
      `UPDATE calendar_connections SET ${setSql} WHERE tenant_id=$1 AND id=$2 AND lease_until=$3${extraWhere}`,
      [r.tenant_id, r.id, lease, ...params]));
  const releaseConns = (rows: readonly ConnectionRow[]) => svc((tx) => tx.query(
    `UPDATE calendar_connections c SET lease_until=NULL
       FROM unnest($1::uuid[], $2::uuid[], $3::timestamptz[]) AS u(tenant_id, id, lease_until)
      WHERE c.tenant_id=u.tenant_id AND c.id=u.id AND c.lease_until=u.lease_until`,
    [rows.map((r) => r.tenant_id), rows.map((r) => r.id), rows.map((r) => r.lease_until)]));
  const releasePushes = (rows: readonly PushRow[]) => svc((tx) => tx.query(
    `UPDATE calendar_pushes p SET lease_until=NULL, attempts=p.attempts-1
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[]) AS u(t, c, b, l)
      WHERE p.tenant_id=u.t AND p.connection_id=u.c AND p.booking_id=u.b AND p.lease_until=u.l AND p.status='pending'`,
    [rows.map((r) => r.tenant_id), rows.map((r) => r.connection_id),
      rows.map((r) => r.booking_id), rows.map((r) => r.lease_until)]));
  const runBatch = async <T extends { tenant_id: string; id?: string; connection_id?: string }>(
    rows: readonly T[], dl: Date | undefined, release: (rest: readonly T[]) => Promise<unknown>,
    step: Exclude<StepName, "notifications">, counts: CalendarRunCounts,
    work: (row: T) => Promise<void>, onError?: (row: T, idx: number, err: unknown) => Promise<boolean>,
  ) => {
    for (const [idx, row] of rows.entries()) {
      if (past(dl)) {
        await release(rows.slice(idx));
        break;
      }
      try { await work(row); }
      catch (err) {
        if (onError && await onError(row, idx, err)) break;
        counts.stepsFailed += 1;
        report({ kind: "step_failed", step, tenantId: row.tenant_id, connectionId: row.connection_id ?? row.id!, error: errMsg(err) });
      }
    }
  };
  const stopQuietly = async (access: string, channelId: string, resourceId: string, counts: CalendarRunCounts, dl?: Date) => {
    if (!resourceId) return;
    try {
      await call((s) => deps.google.stopChannel(access, { channelId, resourceId }, { signal: s }), dl);
      counts.channelsStopped += 1;
    } catch { /* channel expires on its own */ }
  };

  async function notifications(counts: CalendarRunCounts = emptyCounts(), dl?: Date) {
    if (past(dl)) return counts;
    await svc(async (tx) => {
      const at = dt(nowMs());
      const m = (await tx.query<{ marked: number; channels: string[] | null }>(
        `WITH due AS (SELECT channel_id, message_number FROM calendar_push_notifications
           WHERE processed_at IS NULL ORDER BY received_at, channel_id, message_number LIMIT $2 FOR UPDATE SKIP LOCKED),
         marked AS (UPDATE calendar_push_notifications n SET processed_at=$1 FROM due
           WHERE n.channel_id=due.channel_id AND n.message_number=due.message_number RETURNING n.channel_id, n.resource_state)
         SELECT count(*)::int AS marked, array_agg(DISTINCT channel_id) FILTER (WHERE resource_state<>'sync') AS channels FROM marked`,
        [at, cfg.notificationLimit])).rows[0]!;
      counts.notifications += m.marked;
      if (m.channels?.length) counts.markedDue += (await tx.query(
        `UPDATE calendar_connections c SET next_sync_at=$1
           FROM (SELECT tenant_id, id FROM calendar_connections WHERE channel_id=ANY($2::uuid[]) AND status='active') t
          WHERE c.tenant_id=t.tenant_id AND c.id=t.id`, [at, m.channels])).rowCount ?? 0;
      await tx.query("DELETE FROM calendar_push_notifications WHERE processed_at IS NOT NULL AND processed_at < $1",
        [dt(at.getTime() - DAY)]);
    });
    return counts;
  }

  async function disconnects(counts: CalendarRunCounts = emptyCounts(), tokens: Tokens = new Map(), dl?: Date) {
    if (past(dl)) return counts;
    const rows = await claimConns(
      "status='disconnecting'", "updated_at", "", "",
      "c.tenant_id, c.id, c.resource_id, c.refresh_token_sealed, c.channel_id, c.channel_resource_id, c.updated_at, c.lease_until");
    await runBatch(rows, dl, releaseConns, "disconnects", counts, (r) => disconnectOne(r, counts, tokens, dl));
    return counts;
  }
  const retryDisconnect = async (r: ConnectionRow, counts: CalendarRunCounts, code: string) => {
    const at = nowMs();
    await updateByLease(r, r.lease_until, "lease_until=$4, last_error=$5",
      [dt(at + retryDelay(r.updated_at, at)), code], " AND status='disconnecting'");
    counts.disconnectRetries += 1;
    report({ kind: "disconnect_retry", tenantId: r.tenant_id, connectionId: r.id, code });
  };
  async function disconnectOne(r: ConnectionRow, counts: CalendarRunCounts, tokens: Tokens, dl?: Date) {
    const rt = rtOf(r);
    if (rt !== null && r.channel_id && r.channel_resource_id) {
      try { await stopQuietly(await accessToken(tokens, r, dl), r.channel_id, r.channel_resource_id, counts, dl); }
      catch { /* ignored (G-9) */ }
    }
    let revoke = "skipped";
    const shared = r.refresh_token_sealed !== null && (await svc((tx) => tx.query(
      `SELECT 1 FROM calendar_connections l, calendar_connections o
        WHERE l.tenant_id=$1 AND l.id=$2 AND o.status='active' AND NOT (o.tenant_id=$1 AND o.id=$2)
          AND (lower(o.account_email)=lower(l.account_email)
            OR ((o.account_email IS NULL OR l.account_email IS NULL) AND o.tenant_id=$1 AND o.resource_id=$3)) LIMIT 1`,
      [r.tenant_id, r.id, r.resource_id]))).rowCount === 1;
    if (shared) revoke = "shared_grant";
    else if (rt === null && r.refresh_token_sealed !== null) return retryDisconnect(r, counts, "token_unreadable");
    else if (rt !== null) {
      let sent = false;
      try {
        await call((s) => { sent = true; return deps.google.revoke(rt, { signal: s }); }, dl);
        revoke = "revoked";
      } catch (err) {
        if (err instanceof DeadlineReached && !sent) {
          await releaseConns([r]);
          counts.deadlineStops += 1;
          return report({ kind: "deadline_reached", tenantId: r.tenant_id, connectionId: r.id });
        }
        return retryDisconnect(r, counts, classify(err).code);
      }
    }
    const done = await svc(async (tx) => {
      await lockBookingResource(tx, r.tenant_id, r.resource_id);
      if ((await tx.query(
        "SELECT 1 FROM calendar_connections WHERE tenant_id=$1 AND id=$2 AND status='disconnecting' AND lease_until=$3 FOR UPDATE",
        [r.tenant_id, r.id, r.lease_until])).rowCount !== 1) return false;
      const at = dt(nowMs());
      await tx.query("DELETE FROM booking_external_blocks WHERE tenant_id=$1 AND connection_id=$2", [r.tenant_id, r.id]);
      await tx.query(
        `UPDATE calendar_pushes SET status='failed', last_error='disconnected', lease_until=NULL, updated_at=$3
          WHERE tenant_id=$1 AND connection_id=$2 AND status='pending'`, [r.tenant_id, r.id, at]);
      await tx.query(
        `UPDATE calendar_connections SET status='disconnected', refresh_token_sealed=NULL, sync_token=NULL,
           channel_id=NULL, channel_resource_id=NULL, channel_expires_at=NULL, lease_until=NULL, last_error=NULL, updated_at=$3
          WHERE tenant_id=$1 AND id=$2`, [r.tenant_id, r.id, at]);
      return true;
    });
    if (!done) return lostLease(counts, r.tenant_id, r.id);
    counts.disconnected += 1;
    report({ kind: "disconnected", tenantId: r.tenant_id, connectionId: r.id, revoke });
  }

  async function sync(counts: CalendarRunCounts = emptyCounts(), tokens: Tokens = new Map(), dl?: Date) {
    if (past(dl)) return counts;
    const rows = await claimConns(
      "status='active' AND next_sync_at <= $1", "next_sync_at", ", booking_resources r",
      " AND r.tenant_id=c.tenant_id AND r.id=c.resource_id",
      `c.tenant_id, c.id, c.resource_id, c.calendar_id, c.refresh_token_sealed, c.sync_token, c.last_full_sync_at,
       c.last_synced_at, c.created_at, c.updated_at, c.next_sync_at, c.lease_until,
       c.channel_id, c.channel_resource_id, c.channel_expires_at, r.time_zone`);
    rows.sort((a, b) => a.next_sync_at.getTime() - b.next_sync_at.getTime()
      || a.tenant_id.localeCompare(b.tenant_id) || a.id.localeCompare(b.id));
    const leases = new Map<ConnectionRow, { until: Date }>();
    await runBatch(rows, dl, releaseConns, "sync", counts,
      (r) => { const l = { until: r.lease_until }; leases.set(r, l); return syncOne(r, l, counts, tokens, dl); },
      async (r, idx, err) => {
        const l = leases.get(r)!;
        if (err instanceof DeadlineReached && idx > 0) {
          await releaseConns([{ ...r, lease_until: l.until }, ...rows.slice(idx + 1)]);
          counts.deadlineStops += 1;
          report({ kind: "deadline_reached", tenantId: r.tenant_id, connectionId: r.id });
          return true;
        }
        await syncFailed(r, l.until, err, counts).catch((f: unknown) => {
          counts.stepsFailed += 1;
          report({ kind: "step_failed", step: "sync", tenantId: r.tenant_id, connectionId: r.id, error: errMsg(f) });
        });
        return false;
      });
    return counts;
  }
  const renewLease = async (r: ConnectionRow, lease: { until: Date }) => {
    const at = nowMs();
    if (lease.until.getTime() - at > cfg.leaseMs / 2) return;
    const next = dt(at + cfg.leaseMs);
    if ((await updateByLease(r, lease.until, "lease_until=$4", [next], " AND status='active'")).rowCount !== 1)
      throw new LostLease();
    lease.until = next;
  };
  async function listAll(access: string, r: ConnectionRow, lease: { until: Date }, dl: Date | undefined,
    syncToken: string | null, aheadMs = 400 * DAY): Promise<Listing> {
    const at = nowMs();
    const mode = syncToken !== null ? "incremental" : "full";
    const window = syncToken !== null ? null : { start: at - DAY, end: at + aheadMs };
    const base = window === null ? { calendarId: r.calendar_id, syncToken: syncToken! }
      : { calendarId: r.calendar_id, timeMin: dt(window.start).toISOString(), timeMax: dt(window.end).toISOString() };
    const events: GoogleEvent[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < cfg.maxPages; page += 1) {
      const q: ListEventsQuery = pageToken === null ? base : { ...base, pageToken };
      const res: GoogleEventPage = await call((s) => deps.google.listEvents(access, q, { signal: s }), dl);
      events.push(...res.items);
      if (!res.nextPageToken)
        return {
          mode, events, complete: true, window,
          nextSyncToken: res.nextSyncToken && res.nextSyncToken.length <= 2000 ? res.nextSyncToken : null,
        };
      pageToken = res.nextPageToken;
      await renewLease(r, lease);
    }
    return { mode, events, nextSyncToken: null, complete: false, window };
  }
  async function syncOne(r: ConnectionRow, lease: { until: Date }, counts: CalendarRunCounts, tokens: Tokens, dl?: Date) {
    const access = await accessToken(tokens, r, dl);
    const inc = r.sync_token !== null && r.last_full_sync_at !== null
      && nowMs() - r.last_full_sync_at.getTime() < cfg.fullSyncIntervalMs;
    let listing: Listing;
    try { listing = await listAll(access, r, lease, dl, inc ? r.sync_token : null); }
    catch (err) {
      if (!(inc && err instanceof GoogleRequestFailed && (err.code === "sync_token_expired" || err.status === 410))) throw err;
      listing = await listAll(access, r, lease, dl, null);
    }
    if (listing.mode === "full" && !listing.complete) {
      await renewLease(r, lease);
      const near = await listAll(access, r, lease, dl, null, 30 * DAY);
      if (near.complete) listing = { ...listing, near };
    }
    let opened: { id: string; resourceId: string; expiresAt: Date } | null = null;
    if (cfg.webhookUrl && !past(dl) && (r.channel_expires_at === null
      || r.channel_expires_at.getTime() <= nowMs() + cfg.channelRenewBeforeMs)) {
      const channelId = deps.generateId().toLowerCase();
      try {
        const w = await call((s) => deps.google.watch(access, {
          calendarId: r.calendar_id, channelId, address: cfg.webhookUrl!, token: channelToken(cfg.channelSecret, channelId),
        }, { signal: s }), dl);
        if (typeof w.resourceId !== "string" || !w.resourceId.length || w.resourceId.length > 255
          || !Number.isSafeInteger(w.expiresAt) || w.expiresAt <= nowMs()) {
          await stopQuietly(access, channelId, typeof w.resourceId === "string" ? w.resourceId : "", counts, dl);
          throw new GoogleRequestFailed("google_watch_unusable", false);
        }
        opened = { id: channelId, resourceId: w.resourceId, expiresAt: dt(w.expiresAt) };
      } catch (err) {
        counts.channelFailures += 1;
        report({ kind: "channel_failed", tenantId: r.tenant_id, connectionId: r.id, code: classify(err).code });
      }
    }
    const applied = await apply(r, lease.until, listing, opened);
    if (applied !== "applied") {
      if (opened) await stopQuietly(access, opened.id, opened.resourceId, counts, dl);
      if (applied === "lost") lostLease(counts, r.tenant_id, r.id);
      return;
    }
    if (opened) {
      counts.channelsOpened += 1;
      if (r.channel_id && r.channel_resource_id) await stopQuietly(access, r.channel_id, r.channel_resource_id, counts, dl);
    }
    counts.synced += 1;
    report({
      kind: "synced", tenantId: r.tenant_id, connectionId: r.id,
      mode: listing.mode, events: listing.events.length, complete: listing.complete,
    });
  }
  async function apply(r: ConnectionRow, lease: Date, listing: Listing,
    opened: { id: string; resourceId: string; expiresAt: Date } | null): Promise<"applied" | "lost" | "inactive"> {
    const own = { tenantId: r.tenant_id, resourceId: r.resource_id };
    const spansOf = (evs: readonly GoogleEvent[]) => new Map(
      evs.filter((e) => typeof e?.id === "string" && e.id.length >= 1 && e.id.length <= 1024)
        .map((e) => [e.id, busySpan(e, r.time_zone, own)]));
    const busyOf = (m: Map<string, BusySpan | null>) => [...m].filter((e): e is [string, BusySpan] => e[1] !== null);
    const spans = spansOf(listing.events);
    const free = [...spans].filter(([, s]) => s === null).map(([id]) => id);
    const near = listing.near?.window ? { window: listing.near.window, busy: busyOf(spansOf(listing.near.events)) } : null;
    const nearIds = new Set(listing.near?.events.map((e) => e?.id));
    const busy = !near ? busyOf(spans)
      : [...near.busy, ...busyOf(spans).filter(([id, s]) => !nearIds.has(id)
        && (s.start < near.window.start || s.start >= near.window.end))];
    return svc(async (tx) => {
      await lockBookingResource(tx, r.tenant_id, r.resource_id);
      const cur = (await tx.query<{ status: string }>(
        "SELECT status FROM calendar_connections WHERE tenant_id=$1 AND id=$2 AND lease_until=$3 FOR UPDATE",
        [r.tenant_id, r.id, lease])).rows[0];
      if (!cur) return "lost";
      if (cur.status !== "active") {
        await tx.query("UPDATE calendar_connections SET lease_until=NULL WHERE tenant_id=$1 AND id=$2", [r.tenant_id, r.id]);
        return "inactive";
      }
      const at = dt(nowMs());
      const replace = listing.mode === "full" && listing.complete;
      if (replace) await tx.query("DELETE FROM booking_external_blocks WHERE tenant_id=$1 AND connection_id=$2", [r.tenant_id, r.id]);
      else if (near) await tx.query(
        `DELETE FROM booking_external_blocks WHERE tenant_id=$1 AND connection_id=$2
            AND starts_at >= $3 AND starts_at < $4 AND external_id <> ALL($5::text[])`,
        [r.tenant_id, r.id, dt(near.window.start), dt(near.window.end), near.busy.map(([id]) => id)]);
      else if (free.length && listing.mode === "incremental") await tx.query(
        "DELETE FROM booking_external_blocks WHERE tenant_id=$1 AND connection_id=$2 AND external_id=ANY($3::text[])",
        [r.tenant_id, r.id, free]);
      if (busy.length) await tx.query(
        `INSERT INTO booking_external_blocks
           (tenant_id, id, resource_id, starts_at, ends_at, source, created_at, connection_id, external_id)
         SELECT $1, u.id, $2, u.starts_at, u.ends_at, 'google', $3, $4, u.external_id
           FROM unnest($5::uuid[], $6::timestamptz[], $7::timestamptz[], $8::text[]) AS u(id, starts_at, ends_at, external_id)
         ON CONFLICT (tenant_id, connection_id, external_id) WHERE connection_id IS NOT NULL
         DO UPDATE SET starts_at=EXCLUDED.starts_at, ends_at=EXCLUDED.ends_at`,
        [r.tenant_id, r.resource_id, at, r.id, busy.map(() => deps.generateId()),
          busy.map(([, s]) => dt(s.start).toISOString()), busy.map(([, s]) => dt(s.end).toISOString()), busy.map(([id]) => id)]);
      const next = dt(at.getTime() + cfg.pollIntervalMs);
      const lastErr = listing.complete ? null : listing.mode === "full" ? "too_many_events" : "too_many_changes";
      await tx.query(
        `UPDATE calendar_connections SET sync_token=$3, last_synced_at=$4,
           last_full_sync_at=CASE WHEN $5::boolean THEN $4 ELSE last_full_sync_at END,
           next_sync_at=CASE WHEN date_trunc('milliseconds', next_sync_at)=$6 THEN $7 ELSE least(next_sync_at, $7) END,
           lease_until=NULL, last_error=$8, updated_at=$4,
           channel_id=CASE WHEN $9::uuid IS NULL THEN channel_id ELSE $9::uuid END,
           channel_resource_id=CASE WHEN $9::uuid IS NULL THEN channel_resource_id ELSE $10 END,
           channel_expires_at=CASE WHEN $9::uuid IS NULL THEN channel_expires_at ELSE $11::timestamptz END
          WHERE tenant_id=$1 AND id=$2`,
        [r.tenant_id, r.id, listing.nextSyncToken, at, replace, r.next_sync_at, next, lastErr,
          opened?.id ?? null, opened?.resourceId ?? null, opened?.expiresAt ?? null]);
      return "applied";
    });
  }
  const syncFailed = async (r: ConnectionRow, lease: Date, err: unknown, counts: CalendarRunCounts) => {
    if (err instanceof LostLease) return lostLease(counts, r.tenant_id, r.id);
    const { code } = classify(err);
    if (GRANT_GONE.has(code)) {
      if (await markReauth(r.tenant_id, r.id, code, lease)) counts.reauthorized += 1;
      return;
    }
    const at = nowMs();
    await updateByLease(r, lease, "next_sync_at=$4, last_error=$5, lease_until=NULL, updated_at=$6",
      [dt(at + retryDelay(r.last_synced_at ?? r.created_at, at)), code, dt(at)]);
    counts.syncFailed += 1;
    report({ kind: "sync_failed", tenantId: r.tenant_id, connectionId: r.id, code });
  };

  async function pushes(counts: CalendarRunCounts = emptyCounts(), tokens: Tokens = new Map(), dl?: Date) {
    if (past(dl)) return counts;
    const claimed = await svc(async (tx) => {
      const at = dt(nowMs());
      await tx.query(
        `UPDATE calendar_pushes p SET status='failed', last_error='booking_cancelled', lease_until=NULL, updated_at=$1
           FROM bookings b WHERE b.tenant_id=p.tenant_id AND b.id=p.booking_id AND b.status='cancelled'
             AND p.status='pending' AND (p.lease_until IS NULL OR p.lease_until <= $1)`, [at]);
      counts.pushesQueued += (await tx.query(
        `INSERT INTO calendar_pushes (tenant_id, connection_id, booking_id, status, attempts, next_attempt_at, created_at, updated_at)
         SELECT b.tenant_id, c.id, b.id, 'pending', 0, $1, $1, $1 FROM bookings b
           JOIN calendar_connections c ON c.tenant_id=b.tenant_id AND c.resource_id=b.resource_id AND c.status='active'
          WHERE b.status='confirmed' AND b.ends_at > $1
            AND NOT EXISTS (SELECT 1 FROM calendar_pushes p WHERE p.tenant_id=b.tenant_id AND p.connection_id=c.id AND p.booking_id=b.id)
         ON CONFLICT (tenant_id, connection_id, booking_id) DO NOTHING`, [at])).rowCount ?? 0;
      return (await tx.query<PushRow>(
        `WITH due AS (SELECT p.tenant_id, p.connection_id, p.booking_id FROM calendar_pushes p
           JOIN calendar_connections c ON c.tenant_id=p.tenant_id AND c.id=p.connection_id AND c.status='active'
           WHERE p.status='pending' AND p.next_attempt_at <= $1 AND (p.lease_until IS NULL OR p.lease_until <= $1)
             AND EXISTS (SELECT 1 FROM bookings k WHERE k.tenant_id=p.tenant_id AND k.id=p.booking_id AND k.status='confirmed')
           ORDER BY p.next_attempt_at, p.tenant_id, p.booking_id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
         UPDATE calendar_pushes p SET lease_until=$3, attempts=p.attempts+1, updated_at=$1
           FROM due, bookings b, calendar_connections c
          WHERE p.tenant_id=due.tenant_id AND p.connection_id=due.connection_id AND p.booking_id=due.booking_id
            AND b.tenant_id=p.tenant_id AND b.id=p.booking_id AND b.status='confirmed'
            AND c.tenant_id=p.tenant_id AND c.id=p.connection_id
         RETURNING p.tenant_id, p.connection_id, p.booking_id, c.resource_id, p.google_event_id, p.attempts,
           p.lease_until, b.starts_at, b.ends_at, c.calendar_id, c.refresh_token_sealed`,
        [at, cfg.pushLimit, dt(at.getTime() + cfg.leaseMs)])).rows;
    });
    await runBatch(claimed, dl, releasePushes, "pushes", counts, (p) => pushOne(p, counts, tokens, dl));
    return counts;
  }
  async function pushOne(p: PushRow, counts: CalendarRunCounts, tokens: Tokens, dl?: Date) {
    let outcome: { status: "pushed" } | { status: "pending" | "failed"; code: string };
    let sent = false;
    try {
      const access = await accessToken(tokens,
        { tenant_id: p.tenant_id, id: p.connection_id, refresh_token_sealed: p.refresh_token_sealed }, dl);
      const ok = (await svc((tx) => tx.query(
        `SELECT 1 FROM calendar_pushes p
           JOIN calendar_connections c ON c.tenant_id=p.tenant_id AND c.id=p.connection_id AND c.status='active'
           JOIN bookings k ON k.tenant_id=p.tenant_id AND k.id=p.booking_id AND k.status='confirmed'
          WHERE p.tenant_id=$1 AND p.connection_id=$2 AND p.booking_id=$3 AND p.lease_until=$4 AND p.status='pending'`,
        [p.tenant_id, p.connection_id, p.booking_id, p.lease_until]))).rowCount === 1;
      if (!ok) return lostLease(counts, p.tenant_id, p.connection_id, p.booking_id);
      await call((s) => {
        sent = true;
        return deps.google.insertEvent(access, p.calendar_id, {
          id: p.google_event_id, summary: cfg.eventTitle, start: p.starts_at.toISOString(), end: p.ends_at.toISOString(),
          privateProperties: { zs_booking: p.booking_id, zs_tenant: p.tenant_id, zs_resource: p.resource_id },
        }, { signal: s });
      }, dl);
      outcome = { status: "pushed" };
    } catch (err) {
      if (err instanceof DeadlineReached && !sent) return void (await releasePushes([p]));
      const { code, retry } = classify(err);
      if (GRANT_GONE.has(code) && await markReauth(p.tenant_id, p.connection_id, code, null)) counts.reauthorized += 1;
      const again = GRANT_GONE.has(code) || retry || (err instanceof GoogleRequestFailed && err.status === 401);
      outcome = { status: again && p.attempts < cfg.pushMaxAttempts ? "pending" : "failed", code };
    }
    const at = nowMs();
    const rec = await svc((tx) => tx.query(
      `UPDATE calendar_pushes SET status=$5::calendar_push_status, pushed_at=$6, next_attempt_at=$7, last_error=$8,
         lease_until=NULL, updated_at=$9
        WHERE tenant_id=$1 AND connection_id=$2 AND booking_id=$3 AND lease_until=$4 AND status='pending'`,
      [p.tenant_id, p.connection_id, p.booking_id, p.lease_until, outcome.status,
        outcome.status === "pushed" ? dt(at) : null,
        dt(outcome.status === "pending" ? at + backoffMs(p.attempts, cfg.retryBaseMs, cfg.retryMaxMs) : at),
        outcome.status === "pushed" ? null : outcome.code, dt(at)]));
    if (rec.rowCount !== 1) return lostLease(counts, p.tenant_id, p.connection_id, p.booking_id);
    if (outcome.status === "pushed") counts.pushed += 1;
    else {
      counts[outcome.status === "pending" ? "pushRetries" : "pushesFailed"] += 1;
      report({
        kind: "push_failed", tenantId: p.tenant_id, connectionId: p.connection_id,
        bookingId: p.booking_id, code: outcome.code, final: outcome.status === "failed",
      });
    }
  }
  async function runOnce(options: { readonly deadline?: Date } = {}): Promise<CalendarRunCounts> {
    const counts = emptyCounts();
    const tokens: Tokens = new Map();
    const { deadline: dl } = options;
    const fns: Readonly<Record<StepName, () => Promise<unknown>>> = {
      notifications: () => notifications(counts, dl), disconnects: () => disconnects(counts, tokens, dl),
      sync: () => sync(counts, tokens, dl), pushes: () => pushes(counts, tokens, dl),
    };
    for (const [step, fn] of Object.entries(fns) as Array<[StepName, () => Promise<unknown>]>) {
      if (past(dl)) break;
      try { await fn(); }
      catch (err) { counts.stepsFailed += 1; report({ kind: "step_failed", step, error: errMsg(err) }); }
    }
    return counts;
  }
  return { runOnce, notifications, disconnects, sync, pushes, config: cfg };
}
export type CalendarWorker = ReturnType<typeof createCalendarWorker>;
