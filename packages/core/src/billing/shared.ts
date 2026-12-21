import { z } from "zod";
import { Conflict, ValidationFailed, type ActionCommand, type ActionResult } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qFirst, readLimitedJson, readLimitedText, trimEndChar } from "../common.js";
import { secureUrlProblem } from "../edge/auth.js";

export { readLimitedJson as readLimited, readLimitedText };
export const [DAY_MS, CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS] = [86_400_000, 3_600_000, 1_500_000];
export const ENDED_SUB: ReadonlySet<string> = new Set(["canceled", "unpaid", "incomplete_expired", "paused"]);
export type Json = Record<string, unknown>;
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_CHARS = /^[A-Za-z0-9_]+$/;
export const asRecord = (v: unknown): Json | null => asObj(v) ?? null;
export const asMeta = (obj: Json | null): Json => asRecord(obj?.metadata) ?? {};
export const asUuid = (v: unknown): string | null => (typeof v === "string" && UUID_RE.test(v) ? v : null);
export const unixSec = (v: unknown): Date | null => Number.isSafeInteger(v) && (v as number) > 0 ? new Date((v as number) * 1000) : null;
export const nonNegInt = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);
export const stripeId = (v: unknown, prefix = "", max = 250): string | null => {
  const raw = typeof v === "string" ? v : typeof asRecord(v)?.id === "string" ? asRecord(v)!.id as string : null;
  if (raw === null || (prefix && !raw.startsWith(prefix))) return null;
  const rest = prefix ? raw.slice(prefix.length) : raw;
  return rest.length >= 1 && rest.length <= max && ID_CHARS.test(rest) ? raw : null;
};

export const one = qFirst;
export const has = async (tx: Transaction, sql: string, p: unknown[]) => (await tx.query(sql, p)).rowCount === 1;
export const advisoryLock = (tx: Transaction, key: string) => tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
export const iso = (v: Date | null | undefined) => (v ? v.toISOString() : null);
export const prefixCols = (alias: string, cols: string) => cols.split(",").map((c) => `${alias}.${c.trim()}`).join(", ");
export const defaultFetch: FetchLike = (input, init) => fetch(input, init);
export function stripeActionResolver(
  type: "plan_checkout" | "wallet_topup", msg: string, tenantOf: (tx: Transaction) => Promise<string | null | undefined>,
) {
  return async (tx: Transaction, target: { tenantId: string; type: string; id: string }) => {
    if (target.type !== type) throw new ValidationFailed(msg);
    const tenantId = await tenantOf(tx);
    return tenantId && tenantId === target.tenantId ? { tenantId, type, id: target.id } : null;
  };
}

export const formEncode = (entries: ReadonlyArray<readonly [string, string | number]>) =>
  entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
export function httpsUrl(label: string, originOnly = false) {
  return z.string().superRefine((v, ctx) => {
    const problem = secureUrlProblem(label, v);
    if (problem) return void ctx.addIssue({ code: "custom", message: problem });
    if (!originOnly) return;
    const u = new URL(v);
    if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== ""))
      ctx.addIssue({ code: "custom", message: `${label} is an origin only, with no path, query or fragment` });
  });
}
export function stripeAuthShape() {
  return {
    secretKey: z.string().regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,250}$/, "must be a Stripe secret or restricted key"),
    baseUrl: httpsUrl("baseUrl").default("https://api.stripe.com"),
    apiVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/).optional(),
  };
}
export const formatIssues = (issues: readonly z.core.$ZodIssue[], names?: Readonly<Record<string, string>>, empty?: string) =>
  issues.map((i) => `${i.path.length === 0 ? (empty ?? "config")
    : (names?.[String(i.path[0])] ?? (names ? "ENV" : i.path.join(".")))}: ${i.message}`).join("; ");
export function parseCfg<S extends z.ZodType>(schema: S, value: unknown, label: string): z.output<S> {
  const p = schema.safeParse(value);
  if (!p.success) throw new Error(`${label}: ${formatIssues(p.error.issues)}`);
  return p.data;
}
export function parseConfigEnv<S extends z.ZodRawShape>(
  env: Readonly<Record<string, string | undefined>>, envSchema: z.ZodObject<S>, map: Readonly<Record<string, string>>,
  configSchema: z.ZodType, opts?: { empty?: string; transform?: (raw: Json, data: z.infer<z.ZodObject<S>>) => Json },
): { raw: Json; data: z.infer<z.ZodObject<S>> } | null {
  const given = Object.keys(envSchema.shape).filter((k) => env[k] !== undefined && env[k] !== "");
  if (given.length === 0) return null;
  const data = parseCfg(envSchema, Object.fromEntries(given.map((k) => [k, env[k]])), "Invalid environment") as z.infer<z.ZodObject<S>>;
  const rec = data as Json;
  const mapped = Object.fromEntries(Object.entries(map).filter(([, ek]) => rec[ek] !== undefined).map(([ck, ek]) => [ck, rec[ek]]));
  const raw = opts?.transform ? opts.transform(mapped, data) : mapped;
  const checked = configSchema.safeParse(raw);
  if (!checked.success) throw new Error(`Invalid environment: ${formatIssues(checked.error.issues, map, opts?.empty)}`);
  return { raw, data };
}

export class StripeRequestFailed extends Error {
  constructor(readonly code: string, readonly retry: boolean) {
    super(`Stripe request failed: ${code}`); this.name = "StripeRequestFailed";
  }
}
export async function stripeHttp(
  cfg: { readonly baseUrl: string; readonly secretKey: string; readonly apiVersion?: string | undefined; readonly timeoutMs?: number },
  doFetch: FetchLike, path: string,
  opts: { method: "GET" | "POST"; body?: string; idempotencyKey?: string | null; signal?: AbortSignal | undefined },
) {
  const signal = opts.signal ?? (cfg.timeoutMs ? AbortSignal.timeout(cfg.timeoutMs) : undefined);
  let res: Response;
  try {
    res = await doFetch(`${trimEndChar(cfg.baseUrl)}${path}`, {
      method: opts.method, redirect: "manual", ...(signal ? { signal } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      headers: {
        Authorization: `Bearer ${cfg.secretKey}`,
        ...(opts.method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
        ...(cfg.apiVersion ? { "Stripe-Version": cfg.apiVersion } : {}),
      },
    });
  } catch { throw new StripeRequestFailed("stripe_network", true); }
  return { status: res.status, headers: res.headers, body: asRecord(await readLimitedJson(res).catch(() => null)) };
}
export const stripePost = async (
  cfg: { readonly baseUrl: string; readonly secretKey: string; readonly apiVersion?: string | undefined },
  doFetch: FetchLike, path: string, body: string, idempotencyKey: string | null, signal?: AbortSignal,
) => {
  const r = await stripeHttp(cfg, doFetch, path, { method: "POST", body, idempotencyKey, signal });
  if (r.status >= 200 && r.status < 300) return r.body;
  const err = asRecord(r.body?.error);
  const raw = typeof err?.code === "string" ? err.code : typeof err?.type === "string" ? err.type : "";
  const name = raw.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 60);
  // 409 is an in-flight key; 429 and 5xx are Stripe's to retry.
  throw new StripeRequestFailed(`stripe_${r.status}${name ? `_${name}` : ""}`, r.status === 409 || r.status === 429 || r.status >= 500);
};
export function parseSessionAnswer(body: Json | null): { id: string; url: string } {
  if (body && stripeId(body.id, "cs_") && typeof body.url === "string" && body.url.startsWith("https://"))
    return { id: body.id as string, url: body.url };
  throw new StripeRequestFailed("stripe_unreadable_response", true);
}

export const notStripe = () => new Conflict("This business is billed through another provider", { reason: "billing_provider" });
export const isOtherProvider = async (tx: Transaction, tenantId: string) => {
  const r = await one<{ billing_provider: string }>(tx, "SELECT billing_provider FROM tenant_plans WHERE tenant_id=$1", [tenantId]);
  return r !== undefined && r.billing_provider !== "stripe";
};
export const ensureTenantPlan = (tx: Transaction, tenantId: string, at: Date) => tx.query(
  "INSERT INTO tenant_plans (tenant_id, created_at, updated_at) VALUES ($1,$2,$2) ON CONFLICT (tenant_id) DO NOTHING", [tenantId, at]);
export function rememberUrl(table: "wallet_topups" | "plan_checkouts") {
  return (tx: Transaction, tenantId: string, id: string, url: string) =>
    tx.query(`UPDATE ${table} SET checkout_url=$3 WHERE tenant_id=$1 AND id=$2 AND checkout_url IS NULL`, [tenantId, id, url])
      .then(() => undefined);
}

export async function runCheckout<
  T extends { createdAt: string; status: string; id: string },
  F extends { checkoutUrl: string | null; billingProvider: string },
>(i: {
  readonly command: ActionCommand; readonly dispatch: (c: ActionCommand) => Promise<ActionResult>;
  readonly read: () => Promise<F | null>; readonly item: (f: F) => T; readonly remember: (id: string, url: string) => Promise<void>;
  readonly create: (f: F, item: T, expiresAt: number) => Promise<{ url: string }>;
  readonly now: Date; readonly closedReason: string; readonly missingMessage: string;
  readonly expiredMessage: string; readonly check?: (f: F, item: T) => void;
}): Promise<{ item: T; checkoutUrl: string }> {
  await i.dispatch(i.command);
  const found = await i.read();
  if (!found) throw new Conflict(i.missingMessage, { reason: i.closedReason });
  // PL-15: re-checked before every Stripe call (replays included); tenant may have linked to Shopify since.
  if (found.billingProvider !== "stripe") throw notStripe();
  const [item, createdAt] = [i.item(found), Date.parse(i.item(found).createdAt)];
  if (item.status !== "pending" || i.now.getTime() - createdAt > CHECKOUT_RETRY_LIMIT_MS)
    throw new Conflict(i.expiredMessage, { reason: i.closedReason });
  i.check?.(found, item);
  if (found.checkoutUrl !== null) return { item, checkoutUrl: found.checkoutUrl };
  const { url } = await i.create(found, item, Math.floor((createdAt + CHECKOUT_LIFETIME_MS) / 1000));
  await i.remember(item.id, url);
  return { item, checkoutUrl: url };
}
