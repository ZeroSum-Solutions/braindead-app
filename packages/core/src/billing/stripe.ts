// M5 Stripe client, webhook verification, and event intake (stripe.md S-2, S-3, S-9).
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { DatabaseUnavailable, type ScopedDatabase } from "@zs/db";
import {
  type FetchLike, formEncode, formatIssues, httpsUrl, mapEnvFields, parseEnvSection, parseSessionAnswer,
  readLimited, stripeAuthShape, stripePost, StripeRequestFailed,
} from "./shared.js";

export { readLimited, StripeRequestFailed };
export const STRIPE_DEFAULT_BASE_URL = "https://api.stripe.com";
export const STRIPE_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

export const stripeConfigSchema = z.strictObject({
  ...stripeAuthShape(),
  successUrl: httpsUrl("successUrl"), cancelUrl: httpsUrl("cancelUrl"),
  currency: z.string().regex(/^[a-z]{3}$/).default("usd"),
  minTopUp: z.number().int().positive().default(500),
  maxTopUp: z.number().int().positive().max(100_000_000).default(50_000),
  productName: z.string().min(1).max(100).default("Message credit"),
}).refine((c) => c.minTopUp <= c.maxTopUp, "minTopUp must not exceed maxTopUp");
export type StripeConfig = z.input<typeof stripeConfigSchema>;
export type ParsedStripeConfig = z.infer<typeof stripeConfigSchema>;

export interface CheckoutSessionRequest {
  readonly tenantId: string; readonly topupId: string; readonly amount: number; readonly currency: string;
  readonly successUrl: string; readonly cancelUrl: string; readonly productName: string; readonly expiresAt: number;
}
export const checkoutSessionForm = (r: CheckoutSessionRequest): string => formEncode([
  ["mode", "payment"], ["line_items[0][quantity]", 1],
  ["line_items[0][price_data][currency]", r.currency],
  ["line_items[0][price_data][unit_amount]", r.amount],
  ["line_items[0][price_data][product_data][name]", r.productName],
  ["success_url", r.successUrl], ["cancel_url", r.cancelUrl], ["client_reference_id", r.topupId],
  ["metadata[zs_tenant]", r.tenantId], ["metadata[zs_topup]", r.topupId],
  ["payment_intent_data[metadata][zs_tenant]", r.tenantId], ["payment_intent_data[metadata][zs_topup]", r.topupId],
  ["expires_at", r.expiresAt],
]);

export interface StripeClient {
  readonly config: ParsedStripeConfig;
  createCheckoutSession(r: CheckoutSessionRequest, o: { readonly signal?: AbortSignal }): Promise<{ id: string; url: string }>;
}
export function createStripeClient(deps: { readonly config: StripeConfig; readonly fetch?: FetchLike }): StripeClient {
  const parsed = stripeConfigSchema.safeParse(deps.config);
  if (!parsed.success) throw new Error(`Invalid Stripe config: ${formatIssues(parsed.error.issues)}`);
  const config = parsed.data;
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  return {
    config,
    createCheckoutSession: async (r, o) => parseSessionAnswer(
      await stripePost(config, doFetch, "/v1/checkout/sessions", checkoutSessionForm(r), `zst-${r.topupId}`, o.signal)),
  };
}

export const stripeEventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]{1,250}$/), type: z.string().min(1).max(100),
  livemode: z.boolean(), data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
export type StripeEvent = z.infer<typeof stripeEventSchema>;
export const stripeWebhookSecretSchema = z.string().regex(
  /^whsec_[A-Za-z0-9+/=]{16,200}$/, "A Stripe webhook secret looks like whsec_…");
export interface StripeWebhookSecrets { readonly current: string; readonly previous?: string | undefined }
export type StripeWebhookVerification =
  | { readonly ok: true; readonly event: StripeEvent; readonly payload: unknown }
  | { readonly ok: false; readonly reason: "missing_header" | "bad_signature" | "stale" | "bad_event" };

const stripeTag = (secret: string, signed: Buffer) => createHmac("sha256", secret).update(signed).digest();
export const signStripeWebhook = (secret: string, ts: number, body: string | Uint8Array): string =>
  `t=${ts},v1=${stripeTag(secret, Buffer.concat([Buffer.from(`${ts}.`), Buffer.from(body)])).toString("hex")}`;

/** S-3: HMAC over raw bytes, then timestamp tolerance, then event shape. */
export function verifyStripeWebhook(input: {
  readonly secrets: StripeWebhookSecrets; readonly header: string | undefined;
  readonly body: Uint8Array; readonly now: Date; readonly toleranceMs?: number;
}): StripeWebhookVerification {
  const { header } = input;
  if (!header || header.length > 4096) return { ok: false, reason: "missing_header" };
  let ts: string | undefined;
  const given: Buffer[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const [k, v] = [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
    if (k === "t" && ts === undefined) ts = v;
    else if (k === "v1" && /^[0-9a-f]{64}$/.test(v)) given.push(Buffer.from(v, "hex"));
  }
  if (!ts || !/^\d{1,12}$/.test(ts) || given.length === 0) return { ok: false, reason: "missing_header" };
  const signed = Buffer.concat([Buffer.from(`${ts}.`), Buffer.from(input.body)]);
  const expected = [input.secrets.current, input.secrets.previous]
    .filter((s): s is string => s !== undefined).map((s) => stripeTag(s, signed));
  if (!given.some((tag) => expected.some((cand) => timingSafeEqual(tag, cand)))) return { ok: false, reason: "bad_signature" };
  if (Math.abs(input.now.getTime() - Number(ts) * 1000) > (input.toleranceMs ?? STRIPE_WEBHOOK_TOLERANCE_MS))
    return { ok: false, reason: "stale" };
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(input.body).toString("utf8")); } catch { return { ok: false, reason: "bad_event" }; }
  const ev = stripeEventSchema.safeParse(payload);
  return ev.success ? { ok: true, event: ev.data, payload } : { ok: false, reason: "bad_event" };
}

/** S-3: records one verified Stripe event (runtime role: insert-only, idempotent). */
export async function recordStripeEvent(
  db: ScopedDatabase, input: { readonly event: StripeEvent; readonly payload: unknown; readonly now: Date },
): Promise<{ stored: boolean }> {
  if (!db.platform) throw new DatabaseUnavailable("connect");
  return db.platform(async (tx) => ({
    stored: (await tx.query(
      "INSERT INTO stripe_events (id, type, payload, received_at, next_attempt_at) VALUES ($1,$2,$3::jsonb,$4,$4) ON CONFLICT DO NOTHING",
      [input.event.id, input.event.type, JSON.stringify(input.payload), input.now])).rowCount === 1,
  }));
}

const optInt = z.coerce.number().int().positive().optional();
const stripeEnvSchema = z.object({
  STRIPE_SECRET_KEY: z.string().min(1, "is required when any STRIPE_ variable is set"),
  STRIPE_WEBHOOK_SECRET: stripeWebhookSecretSchema, STRIPE_WEBHOOK_PREVIOUS_SECRET: stripeWebhookSecretSchema.optional(),
  STRIPE_LIVEMODE: z.enum(["true", "false"], "must be true or false"),
  STRIPE_SUCCESS_URL: z.string().min(1, "is required when any STRIPE_ variable is set"),
  STRIPE_CANCEL_URL: z.string().min(1, "is required when any STRIPE_ variable is set"),
  STRIPE_CURRENCY: z.string().optional(), STRIPE_TOPUP_MIN: optInt, STRIPE_TOPUP_MAX: optInt,
  STRIPE_API_VERSION: z.string().optional(), STRIPE_BASE_URL: z.string().optional(),
});
const STRIPE_VARS: Readonly<Record<string, string>> = {
  secretKey: "STRIPE_SECRET_KEY", successUrl: "STRIPE_SUCCESS_URL", cancelUrl: "STRIPE_CANCEL_URL",
  currency: "STRIPE_CURRENCY", minTopUp: "STRIPE_TOPUP_MIN", maxTopUp: "STRIPE_TOPUP_MAX",
  apiVersion: "STRIPE_API_VERSION", baseUrl: "STRIPE_BASE_URL",
};
export interface StripeEnv {
  readonly client: StripeConfig;
  readonly webhook: { readonly secrets: StripeWebhookSecrets; readonly livemode: boolean };
}

/** S-9: all-or-none STRIPE_* vars; errors name variables, never values; key mode must match livemode. */
export function parseStripeEnv(env: Readonly<Record<string, string | undefined>>): StripeEnv | null {
  const data = parseEnvSection(env, stripeEnvSchema);
  if (!data) return null;
  const client = mapEnvFields(data, STRIPE_VARS) as unknown as StripeConfig;
  const checked = stripeConfigSchema.safeParse(client);
  if (!checked.success) throw new Error(
    `Invalid environment: ${formatIssues(checked.error.issues, STRIPE_VARS, "STRIPE_TOPUP_MIN, STRIPE_TOPUP_MAX")}`);
  const livemode = data.STRIPE_LIVEMODE === "true";
  if (/^(sk|rk)_live_/.test(data.STRIPE_SECRET_KEY) !== livemode)
    throw new Error("Invalid environment: STRIPE_LIVEMODE does not match the mode of STRIPE_SECRET_KEY");
  return {
    client,
    webhook: {
      livemode,
      secrets: {
        current: data.STRIPE_WEBHOOK_SECRET,
        ...(data.STRIPE_WEBHOOK_PREVIOUS_SECRET !== undefined ? { previous: data.STRIPE_WEBHOOK_PREVIOUS_SECRET } : {}),
      },
    },
  };
}
