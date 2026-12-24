// Shared HTTP, validation, deadline, HMAC, and lease helpers for delivery/, calendar/, and enrichment/.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Transaction } from "@zs/db";
import { asObj, qFirst, readBoundedText, readLimitedText, tryJson } from "../common.js";
import { secureUrlProblem } from "../edge/auth.js";
import type { ProviderSendOutcome } from "./provider.js";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;
type LeaseTable = "message_deliveries" | "enrichment_requests";
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ENETUNREACH", "EHOSTUNREACH"]);
export const CLEAR_LEASE = "lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL";
export function boundedErr(text: string, max = 200) { return (text.replaceAll("\u0000", "").trim() || "unknown").slice(0, max); }
export function posMs(def: number, maxDays = 7) { return z.number().int().positive().max(maxDays * 86_400_000).default(def); }
export function posCnt(max: number, def: number) { return z.number().int().min(1).max(max).default(def); }
export function leasedWorkerConfigShape() {
  return {
    workerId: z.string().min(1).max(200), leaseMs: posMs(60_000), providerTimeoutMs: posMs(15_000),
    maxAttempts: posCnt(50, 6), maxStepErrors: posCnt(50, 5),
    backoffBaseMs: posMs(30_000), backoffMaxMs: posMs(1_800_000), dedupeMarginMs: posMs(600_000),
  };
}
export function leaseHalfRule(c: { providerTimeoutMs: number; leaseMs: number }) { return c.providerTimeoutMs * 2 <= c.leaseMs; }
export const LEASE_HALF_MSG = "providerTimeoutMs must be at most half of leaseMs, so a lease outlives its provider call";
export function jsonOf(raw: string): unknown { const p = tryJson(raw); return p.ok ? p.value : null; }
export async function readBoundedJson(res: Response, limit: number): Promise<
  { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly reason: "too_large" }
> { const o = await readBoundedText(res, limit, false); return o.ok ? { ok: true, body: o.text ? jsonOf(o.text) : null } : o; }
export function connectionCode(error: unknown): string | null {
  for (let i = 0, cur: unknown = error; i < 4 && cur && typeof cur === "object"; i += 1) {
    const { code, cause } = cur as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    cur = cause;
  }
  return null;
}
// Hoisted functions prevent TDZ errors when imported across the auth/session/calendar graph.
export function secureUrlField(label: string) {
  return z.string().superRefine((value, ctx) => {
    const problem = secureUrlProblem(label, value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
}
export function parseOrThrow<T extends z.ZodType>(
  schema: T, value: unknown, prefix: string, vars?: Readonly<Record<string, string>>, Err: new (m: string) => Error = Error,
): z.infer<T> {
  const p = schema.safeParse(value);
  if (p.success) return p.data;
  throw new Err(`${prefix}: ${p.error.issues.map((i) =>
    `${vars ? (vars[String(i.path[0])] ?? i.path.join(".")) : (i.path.join(".") || "config")}: ${i.message}`).join("; ")}`);
}
export function parseEnvKeys<T extends z.ZodType>(schema: T, env: unknown): z.infer<T> {
  const p = schema.safeParse(env);
  if (p.success) return p.data;
  throw new Error(`Invalid environment: ${p.error.issues.map((i) => i.path.join(".")).join(", ")}`);
}
export function parseWorkerConfig<T extends z.ZodType>(schema: T, raw: unknown, label: string, Err: new (m: string) => Error) {
  return parseOrThrow(schema, raw, `Invalid ${label} worker config`, undefined, Err);
}
export function classifyHttpOutcome(
  prefix: string, status: number, body: unknown,
  opts: { idKey: string; idRe: RegExp; errorSuffix: (b: unknown) => string | null; uncertain4xx?: readonly number[] },
): ProviderSendOutcome {
  if (status >= 200 && status < 300) {
    const id = asObj(body)?.[opts.idKey];
    return typeof id === "string" && opts.idRe.test(id)
      ? { status: "accepted", providerMessageId: id } : { status: "uncertain", code: `${prefix}_unreadable_success` };
  }
  const suffix = opts.errorSuffix(body), code = `${prefix}_${status}${suffix ? `_${suffix}` : ""}`;
  return opts.uncertain4xx?.includes(status) ? { status: "uncertain", code }
    : status === 400 || status === 413 || status === 422 ? { status: "rejected", code }
    : { status: status >= 400 && status < 500 ? "failed" : "uncertain", code };
}
export async function postProvider(
  doFetch: Fetch, url: string, init: RequestInit, prefix: string, limit: number, signal: AbortSignal,
  classify: (status: number, body: unknown) => ProviderSendOutcome,
): Promise<ProviderSendOutcome> {
  let res: Response;
  try { res = await doFetch(url, { ...init, redirect: "manual", signal }); }
  catch (err) {
    if (signal.aborted) return { status: "uncertain", code: `${prefix}_timeout` };
    const code = connectionCode(err);
    return code && NOT_SENT.has(code) ? { status: "failed", code: `${prefix}_connect_${code.toLowerCase()}` }
      : { status: "uncertain", code: code ? `${prefix}_network_${code.toLowerCase()}` : `${prefix}_network` };
  }
  const text = await readLimitedText(res, limit).catch(() => null);
  return classify(res.status, text ? jsonOf(text) : null);
}
export async function runWithDeadline<T>(
  timeoutMs: number, work: (signal: AbortSignal) => Promise<T>,
  onTimeout: () => T | Promise<T>, onError: (error: unknown) => T | Promise<T>,
): Promise<T> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => { ctrl.abort(); Promise.resolve().then(onTimeout).then(resolve, reject); }, timeoutMs);
  });
  try { return await Promise.race([Promise.resolve().then(() => work(ctrl.signal)).catch(onError), timedOut]); }
  finally { clearTimeout(timer); }
}
export function anyHmacMatch(
  given: Buffer, secrets: { readonly current: string; readonly previous?: string | undefined }, compute: (s: string) => Buffer,
): boolean {
  let valid = false;
  for (const s of [secrets.current, secrets.previous]) {
    if (s === undefined) continue;
    const expected = compute(s);
    if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
  }
  return valid;
}
export function createLeasedOps<Row extends { tenant_id: string; id: string }>(
  service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>, table: LeaseTable, cols: string,
  cfg: { leaseMs: number; workerId: string; backoffBaseMs: number }, clock: () => Date, genId: () => string, onlyIf = "true",
) {
  return {
    claim: (limit = 10) => {
      const [at, token] = [clock(), genId()];
      return service(async (tx) => (await tx.query<{ tenant_id: string; id: string }>(
        `WITH due AS (SELECT tenant_id, id FROM ${table}
           WHERE ((status IN ('pending','uncertain') AND next_attempt_at <= $1) OR (status='leased' AND lease_expires_at <= $1))
             AND ${onlyIf}
           ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
         UPDATE ${table} t SET status='leased', lease_token=$3, lease_owner=$4, lease_expires_at=$5, updated_at=$1
           FROM due WHERE t.tenant_id=due.tenant_id AND t.id=due.id RETURNING t.tenant_id, t.id`,
        [at, limit, token, cfg.workerId, new Date(at.getTime() + cfg.leaseMs)])).rows
        .map((r) => ({ tenantId: r.tenant_id, id: r.id, leaseToken: token })));
    },
    lock: (tx: Transaction, tenantId: string, id: string, token: string) => qFirst<Row>(tx,
      `SELECT ${cols} FROM ${table} WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='leased' FOR UPDATE`,
      [tenantId, id, token]),
    extend: (tx: Transaction, row: Row, at: Date) => tx.query(
      `UPDATE ${table} SET lease_expires_at=$3 WHERE tenant_id=$1 AND id=$2`,
      [row.tenant_id, row.id, new Date(at.getTime() + cfg.leaseMs)]),
    clear: (tx: Transaction, row: Row, at: Date, setSql: string, params: readonly unknown[]) => tx.query(
      `UPDATE ${table} SET ${setSql}, ${CLEAR_LEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2`,
      [row.tenant_id, row.id, at, ...params]),
    noteError: (tenantId: string, id: string, token: string, text: string) => {
      const at = clock();
      return service((tx) => tx.query(
        `UPDATE ${table} SET step_errors=step_errors+1,
           status=CASE WHEN outcome_unknown THEN 'uncertain' ELSE 'pending' END, next_attempt_at=$4, last_error=$5,
           ${CLEAR_LEASE}, updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND lease_token=$6 AND status='leased'`,
        [tenantId, id, at, new Date(at.getTime() + cfg.backoffBaseMs), text, token])).catch(() => { /* lease expires */ });
    },
  };
}
export async function runLeasedSteps<L, R>(leases: readonly L[], step: (l: L) => Promise<R>, onErr: (l: L, e: unknown) => Promise<R>) {
  const results: R[] = [];
  for (const l of leases) results.push(await step(l).catch((e: unknown) => onErr(l, e)));
  return results;
}
