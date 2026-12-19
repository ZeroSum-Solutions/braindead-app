// Shared primitives for connections/ and shopify/ (zero cycle): constants, bounded HTTP, HMAC,
// limiter charging, signed worker RPC, and short-transaction DB/lease/lock/budget helpers.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import type { Transaction } from "@zs/db";
import { ConnectionsRefused } from "../edge/errors.js";
import type { ConnectionCharge, ConnectionLimiter, ConnectionReceipt } from "./limits.js";
import type { ConnectorEnv } from "./signing.js";
import type { ConnectionStateSecrets } from "./tokens.js";

export const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const CONNECTOR_TIMEOUT_MS = 7_000; // C-10: inside the API request's 10 s deadline.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const KEY_32_RE = /^[A-Za-z0-9_-]{43}$/;
export const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
export const SHOP_GID_RE = /^gid:\/\/shopify\/Shop\/([0-9]{1,20})$/;
export const TENANT_LIVE_SHOPIFY_SQL =
  "SELECT 1 FROM connections WHERE tenant_id=$1 AND toolkit='shopify' AND status IN ('active','reauthorize','disconnecting')";
export const INVALID_BODY = { status: 400 as const, body: { error: "invalid_body" } };

export const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
export const safeReport = <T>(fn: ((event: T) => void) | undefined, event: T): void => {
  try { fn?.(event); } catch { /* a reporter never breaks the caller */ }
};
export const withDeadline = (signal: AbortSignal | undefined, ms = CONNECTOR_TIMEOUT_MS): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};
export const isAppUninstallPayloadConfirmed = (payload: unknown): boolean => {
  const p = asRecord(payload);
  return p !== undefined && Array.isArray(p["userErrors"]) && p["userErrors"].length === 0
    && typeof asRecord(p["app"])?.["id"] === "string";
};
export const tryParseJson = (raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false }; }
};
export const sqlCols = (fields: readonly string[], alias?: string): string =>
  fields.map((f) => (alias ? `${alias}.${f}` : f)).join(", ");

/** Constant-time HMAC-SHA256 check across `{current, previous?}` secrets. */
export function verifyHmacTags(
  secrets: { readonly current: string; readonly previous?: string | undefined },
  data: string | Uint8Array, given: string, encoding: "base64" | "base64url", canonical = true,
): boolean {
  if (!(encoding === "base64url" ? KEY_32_RE : B64_32_RE).test(given)) return false;
  const tag = Buffer.from(given, encoding);
  if (tag.length !== 32 || (canonical && tag.toString(encoding) !== given)) return false;
  let valid = false;
  for (const s of [secrets.current, secrets.previous]) {
    if (s !== undefined && timingSafeEqual(tag, createHmac("sha256", s).update(data).digest())) valid = true;
  }
  return valid;
}

/** Reads at most `maxBytes`; cancels the stream immediately on overflow or read error. */
export async function readBoundedBody(
  response: Response, maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "too_large" }> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "too_large" };
  }
  if (!response.body) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => undefined); return { ok: false, reason: "too_large" }; }
      chunks.push(value);
    }
  } catch (error) { await reader.cancel().catch(() => undefined); throw error; }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

export class ConnectorUnavailable extends Error {
  constructor(readonly detail: "timeout" | "network" | "status" | "malformed" | "too_large") {
    super(`connector ${detail}`);
    this.name = "ConnectorUnavailable";
  }
}

export async function chargeLimiter(
  limiter: ConnectionLimiter, charges: readonly ConnectionCharge[], signal?: AbortSignal, withReceipt = false,
): Promise<ConnectionReceipt | undefined> {
  const opts = signal ? { signal } : {};
  if (withReceipt && limiter.takeWithReceipt) {
    const taken = await limiter.takeWithReceipt(charges, opts);
    if (!taken.ok) throw new ConnectionsRefused("rate_limited", taken.retryAfterSeconds);
    return taken.receipt;
  }
  const taken = await limiter.take(charges, opts);
  if (!taken.ok) throw new ConnectionsRefused("rate_limited", taken.retryAfterSeconds);
  return undefined;
}
export async function tryConnector<T>(work: Promise<T>, isExtra?: (e: unknown) => boolean): Promise<T> {
  try { return await work; } catch (error) {
    if (error instanceof ConnectorUnavailable || isExtra?.(error)) throw new ConnectionsRefused("unavailable");
    throw error;
  }
}

export interface SignedPortConfig {
  readonly workerUrl: string; readonly env: ConnectorEnv; readonly secrets: ConnectionStateSecrets;
  readonly clock: { now(): Date }; readonly fetch?: typeof fetch; readonly timeoutMs?: number;
}
export function createSignedRpcCaller(
  config: SignedPortConfig, prefix: string, maxBytes: number,
  sign: (input: {
    readonly secret: string; readonly env: ConnectorEnv; readonly host: string;
    readonly path: string; readonly body: string; readonly now: Date;
  }) => Record<string, string>,
) {
  const origin = new URL(config.workerUrl);
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? CONNECTOR_TIMEOUT_MS;
  return async function call<Out>(
    operation: string, request: unknown, schema: z.ZodType<Out>,
    signal?: AbortSignal, onHeaders?: (headers: Headers, out: Out) => Out,
  ): Promise<Out> {
    const path = `${prefix}${operation}`, body = JSON.stringify(request);
    const headers = sign({
      secret: config.secrets.current, env: config.env, host: origin.host, path, body, now: config.clock.now(),
    });
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await doFetch(`${origin.origin}${path}`, {
        method: "POST", redirect: "error", headers: { ...headers, "content-type": "application/json" }, body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch { throw new ConnectorUnavailable(timeout.aborted ? "timeout" : "network"); }
    try {
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectorUnavailable("status");
      }
      const read = await readBoundedBody(response, maxBytes);
      if (!read.ok) throw new ConnectorUnavailable("too_large");
      const json = tryParseJson(read.text);
      const parsed = json.ok ? schema.safeParse(json.value) : null;
      if (!parsed?.success) throw new ConnectorUnavailable("malformed");
      return onHeaders ? onHeaders(response.headers, parsed.data) : parsed.data;
    } catch (error) {
      if (error instanceof ConnectorUnavailable) throw error;
      throw new ConnectorUnavailable(timeout.aborted ? "timeout" : "network");
    }
  };
}

export class PassLimit extends Error {
  constructor(readonly why: "time" | "calls" | "budget") { super(`pass limit ${why}`); }
}
export interface PassContext { readonly deadline: number; calls: number; readonly maxCalls: number }

/** Shared service-role DB, lease, and key-lock helpers (C-9, C-22): never hold a tx across external I/O. */
export function createWorkerStore(
  service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>, now: () => Date, leaseMs: number,
) {
  const q = <R extends object = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
    service((tx) => tx.query<R>(sql, [...params]));
  const qRow = <R extends object>(sql: string, params: readonly unknown[] = []) =>
    q<R>(sql, params).then((r) => r.rows[0] ?? null);
  const qHit = (sql: string, params: readonly unknown[] = []) => q(sql, params).then((r) => (r.rowCount ?? 0) > 0);
  const qOne = (sql: string, params: readonly unknown[] = []) => q(sql, params).then((r) => r.rowCount === 1);

  /** MATERIALIZED CTE forces PG16+ to lock and update exactly one row under SKIP LOCKED. */
  async function lease<Row extends { id: string }>(
    table: string, fields: readonly string[], where: string, order: string,
    params: readonly unknown[], skip: readonly string[] = [],
  ): Promise<Row | null> {
    const at = now();
    return qRow<Row>(
      `WITH c AS MATERIALIZED (SELECT tenant_id, id FROM ${table}
        WHERE (${where}) AND (claimed_until IS NULL OR claimed_until <= $2) AND id <> ALL($3::uuid[])
        ORDER BY ${order} LIMIT 1 FOR UPDATE SKIP LOCKED)
       UPDATE ${table} t SET claimed_until=$1 FROM c WHERE t.tenant_id=c.tenant_id AND t.id=c.id
       RETURNING ${sqlCols(fields, "t")}`,
      [new Date(at.getTime() + leaseMs), at, [...skip], ...params]);
  }
  const release = (table: string, row: { tenant_id: string; id: string; claimed_until: Date | null }) =>
    row.claimed_until === null ? Promise.resolve()
      : q(`UPDATE ${table} SET claimed_until=NULL WHERE tenant_id=$1 AND id=$2 AND claimed_until=$3`,
        [row.tenant_id, row.id, row.claimed_until]).then(() => undefined);
  async function each<Row extends { tenant_id: string; id: string; claimed_until: Date | null }>(
    ctx: PassContext, table: string, fields: readonly string[], where: string, order: string,
    params: readonly unknown[], work: (row: Row) => Promise<void>,
  ): Promise<void> {
    const skip: string[] = [];
    for (;;) {
      if (now().getTime() >= ctx.deadline) throw new PassLimit("time");
      const row = await lease<Row>(table, fields, where, order, params, skip);
      if (!row) return;
      skip.push(row.id);
      try { await work(row); } finally { await release(table, row); }
    }
  }
  async function withKeyLock<T>(
    table: string, keyCol: string, key: string, holder: string, lockMs: number, work: () => Promise<T>,
  ): Promise<{ readonly kind: "busy" } | { readonly kind: "done"; readonly value: T }> {
    const at = now();
    const ok = await qOne(
      `INSERT INTO ${table} (${keyCol}, held_until, holder) VALUES ($1,$2,$3)
       ON CONFLICT (${keyCol}) DO UPDATE SET held_until=$2, holder=$3
       WHERE ${table}.held_until <= $4 RETURNING holder`,
      [key, new Date(at.getTime() + lockMs), holder, at]);
    if (!ok) return { kind: "busy" };
    try { return { kind: "done", value: await work() }; }
    finally { await q(`DELETE FROM ${table} WHERE ${keyCol}=$1 AND holder=$2`, [key, holder]).catch(() => undefined); }
  }
  return { q, qRow, qHit, qOne, lease, release, each, withKeyLock };
}
