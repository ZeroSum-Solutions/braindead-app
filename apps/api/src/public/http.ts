// Shared HTTP helpers for anonymous public and webhook routes (API-safe; no worker-only imports).
import { createHash, timingSafeEqual } from "node:crypto";
import { type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { apiErrorBody, REFUND_BUDGET_MS, verifyResendWebhook, type EdgeDependencies, type ResendWebhookSecrets } from "@zs/core";
import type { AppEnv } from "../app.js";
import { addressBucket, type ClientIpConfig } from "./client-ip.js";
import { createMemoryRateLimiter, DEFAULT_RATE_LIMITS, type Charge, type ChargeReceipt, type RateLimiter, type RateLimits } from "./limiter.js";
import { RateLimited } from "./routes.js";

export const NO_STORE = { "Cache-Control": "no-store" } as const;
export const CALLBACK_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } as const;
export const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(["55P03", "40001", "40P01", "57014"]);
export const sha256Digest = (value: string) => createHash("sha256").update(value).digest();
export const socketOf = (c: Context<AppEnv>) =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
export const callerBucket = (c: Context<AppEnv>, resolve: (s: string | undefined, r: (n: string) => string | undefined) => string) => {
  const address = resolve(socketOf(c), (name) => c.req.header(name));
  return { address, bucket: addressBucket(address) };
};
export const setHeaders = (c: Context, headers: Readonly<Record<string, string>>) => {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
};
export const noStore = async (c: Context<AppEnv>, next: () => Promise<void>) => { await next(); c.header("Cache-Control", "no-store"); };
export const limitBody = (maxSize: number, headers?: Readonly<Record<string, string>>) =>
  bodyLimit({ maxSize, onError: (c) => c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413, headers) });
export const bearerOf = (c: Context<AppEnv>): string | null =>
  /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "")?.[1] ?? null;
/** Constant-time check of a shared bearer secret, which may be in rotation. */
export function sharedBearer(secrets: { readonly current: string; readonly previous?: string }) {
  const accepted = [secrets.current, ...(secrets.previous === undefined ? [] : [secrets.previous])].map(sha256Digest);
  return (c: Context<AppEnv>): boolean => {
    const token = bearerOf(c);
    if (token === null) return false;
    const given = sha256Digest(token);
    return accepted.map((secret) => timingSafeEqual(given, secret)).some(Boolean);
  };
}

const takeOptions = (edge: EdgeDependencies, c: Context<AppEnv>) =>
  ({ signal: c.var.signal, remainingMs: () => c.var.deadline - edge.clock.now().getTime() });
export async function admitLimit(limiter: RateLimiter, edge: EdgeDependencies, c: Context<AppEnv>, charges: readonly Charge[]) {
  const taken = await limiter.take(charges, takeOptions(edge, c));
  if (!taken.ok) throw new RateLimited(taken.retryAfterSeconds);
}
/** As `admitLimit`, and returns what gives the charge back. Each time costs a unit of `cap`; past it, or on any fault, the charge stays. */
export async function admitRefundable(
  limiter: RateLimiter, edge: EdgeDependencies, c: Context<AppEnv>, charges: readonly Charge[], cap: Charge,
): Promise<() => Promise<void>> {
  const options = takeOptions(edge, c);
  const taken = await (limiter.takeWithReceipt?.(charges, options) ?? limiter.take(charges, options));
  if (!taken.ok) throw new RateLimited(taken.retryAfterSeconds);
  const receipt = "receipt" in taken ? (taken.receipt as ChargeReceipt) : null;
  return async () => {
    if (receipt === null || !limiter.refund) return;
    const within = { ...options, signal: AbortSignal.any([c.var.signal, AbortSignal.timeout(REFUND_BUDGET_MS)]) };
    try { if ((await limiter.take([cap], within)).ok) await limiter.refund(receipt, within); } catch { /* It stays. */ }
  };
}
export const rateLimitsOf = (edge: EdgeDependencies, cfg: { readonly limits?: Partial<RateLimits>; readonly limiter?: RateLimiter }) =>
  ({ limits: { ...DEFAULT_RATE_LIMITS, ...cfg.limits } as RateLimits, limiter: cfg.limiter ?? createMemoryRateLimiter(edge.clock) });
export const jsonHandled = (c: Context<AppEnv>, out: { readonly handled: boolean; readonly reason?: string }) =>
  c.json(out.handled ? { handled: true } : { handled: false, reason: out.reason }, 200);
export function verifySvixResend(c: Context<AppEnv>, secrets: ResendWebhookSecrets, body: Uint8Array, now: Date) {
  const v = verifyResendWebhook({
    secrets, body, now,
    headers: {
      id: c.req.header("svix-id") ?? c.req.header("webhook-id"),
      timestamp: c.req.header("svix-timestamp") ?? c.req.header("webhook-timestamp"),
      signature: c.req.header("svix-signature") ?? c.req.header("webhook-signature"),
    },
  });
  if (v.ok) return { ok: true as const, id: v.id, payload: v.payload };
  return {
    ok: false as const,
    response: v.reason === "bad_json"
      ? c.json(apiErrorBody("ValidationFailed", "Invalid webhook payload"), 400)
      : c.json(apiErrorBody("Unauthorized", "Invalid webhook signature"), 401),
  };
}
export function callbackRedirect(c: Context<AppEnv>, returnUrl: string, params: Record<string, string>, header?: [string, string]) {
  const target = new URL(returnUrl);
  for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
  if (header) c.header(header[0], header[1]);
  setHeaders(c, CALLBACK_HEADERS);
  return c.redirect(target.toString(), 303);
}
export type { ClientIpConfig };
