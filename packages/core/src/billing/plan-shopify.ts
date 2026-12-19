// Shopify Partner API reader (plans.md PL-15, PL-16, PL-18, PL-20). Errors never read as "no contract".
import { z } from "zod";
import type { HubPlan, PlanInterval } from "@zs/contracts";
import { secureUrlProblem } from "../edge/auth.js";
import { readLimitedText } from "./shared.js";

export const SHOPIFY_PLAN_KEYS = ["hub_solo", "hub_studio", "hub_pro", "hub_studio_founding", "hub_pro_founding"] as const;
export type ShopifyPlanKey = (typeof SHOPIFY_PLAN_KEYS)[number];
export const SHOPIFY_PLAN_KEY_PLANS: Readonly<Record<ShopifyPlanKey, { plan: HubPlan; founding: boolean }>> = Object.freeze({
  hub_solo: { plan: "solo", founding: false }, hub_studio: { plan: "studio", founding: false },
  hub_pro: { plan: "pro", founding: false }, hub_studio_founding: { plan: "studio", founding: true },
  hub_pro_founding: { plan: "pro", founding: true },
});
export const SHOPIFY_INTERVALS: Readonly<Record<string, PlanInterval>> = Object.freeze({ EVERY_30_DAYS: "month", ANNUAL: "year" });
export const SHOPIFY_SHOP_GID = /^gid:\/\/shopify\/Shop\/[0-9]{1,20}$/;
export const SHOPIFY_SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
export const SHOPIFY_PARTNER_DEFAULT_BASE_URL = "https://partners.shopify.com";
export const SHOPIFY_PARTNER_DEFAULT_VERSION = "2026-10";

const handleSchema = z.string().min(1).max(255).regex(/^[A-Za-z0-9_.-]+$/, "a plan handle has letters, digits, _ . -");
export const shopifyBillingConfigSchema = z.strictObject({
  partnerId: z.string().regex(/^[0-9]{1,20}$/, "the Partner ID is the number in the Partner Dashboard URL"),
  token: z.string().min(16).max(500).regex(/^\S+$/, "the Partner API token has no spaces"),
  appId: z.string().regex(/^[0-9]{1,20}$/, "the app ID is numeric"),
  planHandles: z.strictObject(
    Object.fromEntries(SHOPIFY_PLAN_KEYS.map((k) => [k, handleSchema])) as Record<ShopifyPlanKey, typeof handleSchema>,
  ).refine((h) => new Set(Object.values(h)).size === SHOPIFY_PLAN_KEYS.length, "every plan handle must be distinct"),
  apiVersion: z.string().regex(/^[0-9]{4}-[0-9]{2}$/).default(SHOPIFY_PARTNER_DEFAULT_VERSION),
  baseUrl: z.string().superRefine((v, ctx) => {
    const problem = secureUrlProblem("baseUrl", v);
    if (problem) return void ctx.addIssue({ code: "custom", message: problem });
    const u = new URL(v);
    if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== ""))
      ctx.addIssue({ code: "custom", message: "baseUrl is an origin only, with no path, query or fragment" });
  }).default(SHOPIFY_PARTNER_DEFAULT_BASE_URL),
  timeoutMs: z.number().int().min(500).max(30_000).default(8_000),
});
export type ShopifyBillingConfig = z.input<typeof shopifyBillingConfigSchema>;
export type ParsedShopifyBillingConfig = z.output<typeof shopifyBillingConfigSchema>;
export interface ShopifyContract {
  readonly shopId: string; readonly billingPeriod: string; readonly trialEndsAt: Date | null;
  readonly cycleEnd: Date | null; readonly cancelAtEndOfCycle: boolean; readonly handles: readonly string[];
}
export class ShopifyPartnerError extends Error {
  constructor(message: string, readonly stopPass: boolean) { super(message); this.name = "ShopifyPartnerError"; }
}
export interface ShopifySubscriptionReader {
  readonly config: ParsedShopifyBillingConfig;
  active(shopId: string, options?: { readonly timeoutMs?: number }): Promise<ShopifyContract | null>;
}

const QUERY = `query ActiveSubscription($appId: ID!, $shopId: ID!) { activeSubscription(appId: $appId, shopId: $shopId) {
  shop { id } billingPeriod cancelAtEndOfCycle trialEndsAt currentBillingCycle { endTime } items { handle } } }`;
const dt = z.iso.datetime({ offset: true });
const answerSchema = z.object({
  data: z.object({
    activeSubscription: z.object({
      shop: z.object({ id: z.string() }), billingPeriod: z.string().min(1).max(64), cancelAtEndOfCycle: z.boolean(),
      trialEndsAt: dt.nullable(), currentBillingCycle: z.object({ endTime: dt }).nullable(),
      items: z.array(z.object({ handle: z.string().max(255) })).max(50),
    }).nullable(),
  }),
});
function partnerFail(msg: string, stop = false): never { throw new ShopifyPartnerError(msg, stop); }
const redacted = (s: string, token: string) => s.slice(0, 4_096).split(token).join("[redacted]")
  .replace(/\bprt[a-z]*_[A-Za-z0-9]+/g, "[redacted]").replace(/[A-Za-z0-9_\-]{16,}/g, "[redacted]")
  .replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
const throttled = (errors: unknown[]) => errors.some((raw) => {
  const e = raw && typeof raw === "object" ? raw as { message?: unknown; extensions?: { code?: unknown } } : {};
  const code = String(e.extensions?.code ?? "");
  return code === "429" || code === "THROTTLED" || (typeof e.message === "string" && /too many requests|throttled/i.test(e.message));
});

function parseContract(body: unknown, shopId: string, token: string): ShopifyContract | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) partnerFail("The Partner API answer is malformed");
  const rawErrors = (body as { errors?: unknown }).errors;
  if (rawErrors !== undefined && rawErrors !== null && !Array.isArray(rawErrors))
    partnerFail("The Partner API answer is malformed");
  const errors: unknown[] = Array.isArray(rawErrors) ? rawErrors : [];
  if (errors.length > 0) {
    if (throttled(errors)) partnerFail("The Partner API is throttling", true);
    const msg = errors[0] && typeof errors[0] === "object" ? (errors[0] as { message?: unknown }).message : undefined;
    partnerFail(`The Partner API refused: ${typeof msg === "string" ? redacted(msg, token) : "unknown error"}`);
  }
  const parsed = answerSchema.safeParse(body);
  if (!parsed.success) partnerFail("The Partner API answer is malformed");
  const c = parsed.data.data.activeSubscription;
  if (c === null) return null;
  if (c.shop.id !== shopId) partnerFail("The Partner API answered for another shop");
  return {
    shopId: c.shop.id, billingPeriod: c.billingPeriod, cancelAtEndOfCycle: c.cancelAtEndOfCycle,
    trialEndsAt: c.trialEndsAt === null ? null : new Date(c.trialEndsAt),
    cycleEnd: c.currentBillingCycle === null ? null : new Date(c.currentBillingCycle.endTime),
    handles: c.items.map((i) => i.handle),
  };
}

export function createShopifySubscriptionReader(i: {
  readonly config: ShopifyBillingConfig; readonly fetch?: typeof fetch;
}): ShopifySubscriptionReader {
  const config = shopifyBillingConfigSchema.parse(i.config);
  const [send, appGid] = [i.fetch ?? fetch, `gid://shopify/App/${config.appId}`];
  const url = new URL(`/${config.partnerId}/api/${config.apiVersion}/graphql.json`, config.baseUrl).toString();
  return {
    config,
    async active(shopId, opts = {}) {
      if (!SHOPIFY_SHOP_GID.test(shopId)) partnerFail("Not a shop GID");
      const timeoutMs = Math.max(1, Math.min(config.timeoutMs, Math.floor(opts.timeoutMs ?? config.timeoutMs)));
      let res: Response;
      try {
        res = await send(url, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "Content-Type": "application/json", Accept: "application/json",
            "X-Shopify-Access-Token": config.token, "User-Agent": "zs-business-billing",
          },
          body: JSON.stringify({ query: QUERY, variables: { appId: appGid, shopId } }),
        });
      } catch { partnerFail("The Partner API is unreachable", true); }
      if (res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => undefined);
        partnerFail(`The Partner API answered ${res.status}`, true);
      }
      let text: string | null;
      try { text = await readLimitedText(res); } catch { partnerFail("The Partner API answer was cut off", true); }
      if (text === null) partnerFail("The Partner API answer is too large");
      if (!res.ok) partnerFail(`The Partner API answered ${res.status}`, true);
      let body: unknown;
      try { body = JSON.parse(text); } catch { partnerFail(`The Partner API answered ${res.status} without JSON`); }
      return parseContract(body, shopId, config.token);
    },
  };
}
