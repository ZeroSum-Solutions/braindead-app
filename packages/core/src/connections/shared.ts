// Shared primitives for connections/ and shopify/ (zero cycle): constants, bounded HTTP, HMAC,
// limiter charging, signed worker RPC, and short-transaction DB/lease/lock helpers.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { Conflict } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qFirst, qHit as txHit, readBoundedText, tryJson } from "../common.js";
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
export const hasLiveToolkit = (tx: Transaction, tenantId: string, toolkit: string) => txHit(tx,
  `SELECT 1 FROM connections WHERE tenant_id=$1 AND toolkit=${toolkit === "shopify" ? "'shopify'" : "$2"}`
  + " AND status IN ('active','reauthorize','disconnecting')", toolkit === "shopify" ? [tenantId] : [tenantId, toolkit]);
export async function requireNotConnected(tx: Transaction, tenantId: string, toolkit: string): Promise<void> {
  if (await hasLiveToolkit(tx, tenantId, toolkit)) {
    throw new Conflict("This app is already connected", { reason: "already_connected" });
  }
}
export const withDeadline = (signal: AbortSignal | undefined, ms = CONNECTOR_TIMEOUT_MS): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};
export const isAppUninstallPayloadConfirmed = (payload: unknown): boolean => {
  const p = asObj(payload);
  return p !== undefined && Array.isArray(p["userErrors"]) && p["userErrors"].length === 0
    && typeof asObj(p["app"])?.["id"] === "string";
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

export type BoundedFetch =
  | {
    readonly ok: true; readonly status: number; readonly headers: Headers; readonly text: string;
    readonly json: ReturnType<typeof tryJson>;
  }
  | { readonly ok: false; readonly reason: "timeout" | "network" | "status" | "too_large"; readonly status?: number };
/** Runs a no-redirect request under timeout + bounded body reading (`maxErrorBytes` drops oversized error bodies). */
export async function fetchBounded(
  doFetch: typeof fetch, url: string, init: RequestInit,
  opts: { timeoutMs: number; signal?: AbortSignal; maxBytes: number; maxErrorBytes?: number; acceptStatus?: number },
): Promise<BoundedFetch> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const why = (e?: unknown): "timeout" | "network" =>
    timeout.aborted || (e instanceof Error && e.name === "TimeoutError") ? "timeout" : "network";
  let res: Response;
  try {
    res = await doFetch(url, {
      ...init, redirect: "error", signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
    });
  } catch (e) { return { ok: false, reason: why(e) }; }
  if (opts.acceptStatus !== undefined && res.status !== opts.acceptStatus) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "status", status: res.status };
  }
  const dropErr = !res.ok && opts.maxErrorBytes !== undefined;
  try {
    const read = await readBoundedText(res, dropErr ? opts.maxErrorBytes! : opts.maxBytes);
    if (!read.ok) {
      return dropErr
        ? { ok: true, status: res.status, headers: res.headers, text: "", json: { ok: false } }
        : { ok: false, reason: "too_large", status: res.status };
    }
    return { ok: true, status: res.status, headers: res.headers, text: read.text, json: read.text ? tryJson(read.text) : { ok: false } };
  } catch (e) { return { ok: false, reason: why(e), status: res.status }; }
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
  const taken = withReceipt && limiter.takeWithReceipt
    ? await limiter.takeWithReceipt(charges, opts) : await limiter.take(charges, opts);
  if (!taken.ok) throw new ConnectionsRefused("rate_limited", taken.retryAfterSeconds);
  return "receipt" in taken ? (taken.receipt as ConnectionReceipt | undefined) : undefined;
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
  const origin = new URL(config.workerUrl), doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? CONNECTOR_TIMEOUT_MS;
  return async function call<Out>(
    operation: string, request: unknown, schema: z.ZodType<Out>,
    signal?: AbortSignal, onHeaders?: (headers: Headers, out: Out) => Out,
  ): Promise<Out> {
    const path = `${prefix}${operation}`, body = JSON.stringify(request);
    const headers = sign({
      secret: config.secrets.current, env: config.env, host: origin.host, path, body, now: config.clock.now(),
    });
    const res = await fetchBounded(doFetch, `${origin.origin}${path}`,
      { method: "POST", headers: { ...headers, "content-type": "application/json" }, body },
      { timeoutMs, ...(signal ? { signal } : {}), maxBytes, acceptStatus: 200 });
    if (!res.ok) throw new ConnectorUnavailable(res.reason);
    const parsed = res.json.ok ? schema.safeParse(res.json.value) : null;
    if (!parsed?.success) throw new ConnectorUnavailable("malformed");
    return onHeaders ? onHeaders(res.headers, parsed.data) : parsed.data;
  };
}
export async function dispatchRpc(
  req: z.ZodType, run: (data: never, signal?: AbortSignal) => Promise<unknown>, rawBody: string, signal?: AbortSignal,
): Promise<{ readonly status: 200 | 400; readonly body: unknown }> {
  const json = tryJson(rawBody);
  const parsed = json.ok ? req.safeParse(json.value) : null;
  return parsed?.success ? { status: 200, body: await run(parsed.data as never, signal) }
    : { status: 400 as const, body: { error: "invalid_body" } };
}

export class PassLimit extends Error { constructor(readonly why: "time" | "calls" | "budget") { super(`pass limit ${why}`); } }
export interface PassContext { readonly deadline: number; calls: number; readonly maxCalls: number }

/** Shared service-role DB, lease, and key-lock helpers (C-9, C-22): never hold a tx across external I/O. */
export function createWorkerStore(
  service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>, now: () => Date, leaseMs: number,
) {
  const q = <R extends object = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
    service((tx) => tx.query<R>(sql, [...params]));
  const qRow = <R extends object>(sql: string, params: readonly unknown[] = []) =>
    service((tx) => qFirst<R>(tx, sql, params)).then((r) => r ?? null);
  const qHit = (sql: string, params: readonly unknown[] = []) => service((tx) => txHit(tx, sql, params));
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
