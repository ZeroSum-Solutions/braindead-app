// Hub plans' Stripe calls (plans.md PL-5, PL-6, PL-10, PL-13). Injected fetch/clock only.
import { z } from "zod";
import { ALL_PLAN_PRICE_KEYS } from "@zs/contracts";
import {
  type FetchLike, formEncode, formatIssues, httpsUrl, mapEnvFields, parseEnvSection,
  parseSessionAnswer, stripeAuthShape, stripeHttp, stripePost, StripeRequestFailed,
} from "./shared.js";
import { stripeConfigSchema, type StripeConfig } from "./stripe.js";

export const planConfigSchema = z.strictObject({
  prices: z.record(z.string(), z.string().regex(/^price_[A-Za-z0-9_]{1,250}$/, "must be a Stripe price ID"))
    .refine((p) => ALL_PLAN_PRICE_KEYS.every((k) => typeof p[k] === "string")
      && Object.keys(p).every((k) => ALL_PLAN_PRICE_KEYS.includes(k)),
    `must map exactly these lookup keys: ${ALL_PLAN_PRICE_KEYS.join(", ")}`),
  returnUrl: httpsUrl("returnUrl"),
  trialDays: z.number().int().min(0).max(30).default(14),
  portalConfiguration: z.string().regex(/^bpc_[A-Za-z0-9_]{1,250}$/).optional(),
});
export type PlanConfig = z.input<typeof planConfigSchema>;
export type ParsedPlanConfig = z.infer<typeof planConfigSchema>;

export interface SubscriptionCheckoutRequest {
  readonly tenantId: string; readonly checkoutId: string; readonly planPriceId: string;
  readonly addonPriceId: string | null; readonly extraConnections: number; readonly customerId: string | null;
  readonly trialDays: number; readonly successUrl: string; readonly cancelUrl: string; readonly expiresAt: number;
}
/** PL-5: fixed-order form encoding so retries are byte-for-byte identical. */
export const subscriptionCheckoutForm = (r: SubscriptionCheckoutRequest): string => formEncode([
  ["mode", "subscription"], ["line_items[0][price]", r.planPriceId], ["line_items[0][quantity]", 1],
  ...(r.addonPriceId !== null && r.extraConnections > 0
    ? [["line_items[1][price]", r.addonPriceId], ["line_items[1][quantity]", r.extraConnections]] as const : []),
  ...(r.customerId !== null ? [["customer", r.customerId]] as const : []),
  ["success_url", r.successUrl], ["cancel_url", r.cancelUrl], ["client_reference_id", r.checkoutId],
  ["metadata[zs_tenant]", r.tenantId], ["metadata[zs_checkout]", r.checkoutId],
  ["subscription_data[metadata][zs_tenant]", r.tenantId], ["subscription_data[metadata][zs_checkout]", r.checkoutId],
  ...(r.trialDays > 0 ? [["subscription_data[trial_period_days]", r.trialDays]] as const : []),
  ["payment_method_collection", "always"], ["expires_at", r.expiresAt],
]);

export interface StripePlansClient {
  readonly config: ParsedPlanConfig;
  createSubscriptionCheckout(r: SubscriptionCheckoutRequest, o: { readonly signal?: AbortSignal }): Promise<{ id: string; url: string }>;
  createPortalSession(r: { readonly customerId: string }, o: { readonly signal?: AbortSignal }): Promise<{ url: string }>;
}

export function createStripePlansClient(deps: {
  readonly stripe: StripeConfig; readonly plans: PlanConfig; readonly fetch?: FetchLike;
}): StripePlansClient {
  const stripe = stripeConfigSchema.safeParse(deps.stripe);
  if (!stripe.success) throw new Error("Invalid Stripe config");
  const parsed = planConfigSchema.safeParse(deps.plans);
  if (!parsed.success) throw new Error(`Invalid plan config: ${formatIssues(parsed.error.issues)}`);
  const config = parsed.data;
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  return {
    config,
    createSubscriptionCheckout: async (r, o) => parseSessionAnswer(
      await stripePost(stripe.data, doFetch, "/v1/checkout/sessions", subscriptionCheckoutForm(r), `zsp-${r.checkoutId}`, o.signal)),
    async createPortalSession(r, o) {
      const body = await stripePost(stripe.data, doFetch, "/v1/billing_portal/sessions", formEncode([
        ["customer", r.customerId], ["return_url", config.returnUrl],
        ...(config.portalConfiguration ? [["configuration", config.portalConfiguration]] as const : []),
      ]), null, o.signal);
      if (body && typeof body.url === "string" && body.url.startsWith("https://")) return { url: body.url };
      throw new StripeRequestFailed("stripe_unreadable_response", true);
    },
  };
}

const planEnvSchema = z.object({
  STRIPE_PLAN_PRICES: z.string().min(2, "is required when any STRIPE_PLAN_ variable is set"),
  STRIPE_PLAN_RETURN_URL: z.string().min(1, "is required when any STRIPE_PLAN_ variable is set"),
  STRIPE_PLAN_TRIAL_DAYS: z.coerce.number().int().min(0).max(30).optional(),
  STRIPE_PORTAL_CONFIGURATION: z.string().optional(),
});
const PLAN_VARS: Readonly<Record<string, string>> = {
  prices: "STRIPE_PLAN_PRICES", returnUrl: "STRIPE_PLAN_RETURN_URL",
  trialDays: "STRIPE_PLAN_TRIAL_DAYS", portalConfiguration: "STRIPE_PORTAL_CONFIGURATION",
};

export function parsePlanEnv(env: Readonly<Record<string, string | undefined>>): PlanConfig | null {
  const data = parseEnvSection(env, planEnvSchema);
  if (!data) return null;
  let prices: unknown;
  try { prices = JSON.parse(data.STRIPE_PLAN_PRICES); } catch {
    throw new Error("Invalid environment: STRIPE_PLAN_PRICES must be a JSON object");
  }
  const config = { ...mapEnvFields(data, PLAN_VARS), prices } as unknown as PlanConfig;
  const checked = planConfigSchema.safeParse(config);
  if (!checked.success) throw new Error(`Invalid environment: ${formatIssues(checked.error.issues, PLAN_VARS)}`);
  return config;
}

export interface StripeSubscriptionRead { readonly subscription: Record<string, unknown>; readonly providerTime: Date | null }
export interface StripeSubscriptionReader { retrieve(subscriptionId: string): Promise<StripeSubscriptionRead | null> }
export const subscriptionReaderConfigSchema = z.strictObject({
  ...stripeAuthShape(), timeoutMs: z.number().int().min(100).max(20_000).default(5_000),
});
export type SubscriptionReaderConfig = z.input<typeof subscriptionReaderConfigSchema>;

export function createStripeSubscriptionReader(deps: {
  readonly config: SubscriptionReaderConfig; readonly fetch?: FetchLike;
}): StripeSubscriptionReader {
  const parsed = subscriptionReaderConfigSchema.safeParse(deps.config);
  if (!parsed.success)
    throw new Error(`Invalid Stripe reader config: ${parsed.error.issues.map((i) => i.path.join(".") || "config").join(", ")}`);
  const config = parsed.data;
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  return {
    async retrieve(subscriptionId) {
      if (!/^sub_[A-Za-z0-9_]{1,250}$/.test(subscriptionId)) return null;
      const { status, headers, body } = await stripeHttp(
        config, doFetch, `/v1/subscriptions/${subscriptionId}`, { method: "GET" });
      if (status === 404) return null;
      if (status >= 200 && status < 300 && body && body.object === "subscription" && body.id === subscriptionId) {
        const d = headers.get("date") ? new Date(headers.get("date")!) : null;
        return { subscription: body, providerTime: d && Number.isFinite(d.getTime()) ? d : null };
      }
      throw new StripeRequestFailed(`stripe_${status}`, true);
    },
  };
}
