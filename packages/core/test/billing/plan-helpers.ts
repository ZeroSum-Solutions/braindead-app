// Pure Hub plan test helpers (plans.md); `stubPlans` is also imported by permissions.test.ts.
import { ALL_PLAN_PRICE_KEYS, planLookupKey, type HubPlan, type PlanInterval } from "@zs/contracts";
import { createStripePlansClient, type StripePlansClient } from "../../src/billing/plan-stripe.js";
import type { FakeSubscription } from "./fake-stripe-plans.js";

export const PLAN_SECRET_KEY = ["sk", "test", "p".repeat(24)].join("_");
export const READ_KEY = ["rk", "test", "r".repeat(24)].join("_");
export const PLAN_RETURN_URL = "https://app.haldenrowe.example/settings/plan";
export const PLAN_PRICES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(ALL_PLAN_PRICE_KEYS.map((k) => [k, `price_${k}`])));
const WALLET = "https://app.haldenrowe.example/wallet";

export const plansClient = (baseUrl: string, over: { trialDays?: number } = {}): StripePlansClient => createStripePlansClient({
  stripe: { secretKey: PLAN_SECRET_KEY, baseUrl, successUrl: `${WALLET}/paid`, cancelUrl: WALLET },
  plans: { prices: { ...PLAN_PRICES }, returnUrl: PLAN_RETURN_URL, trialDays: over.trialDays ?? 14 },
});

export const stubPlans = (): StripePlansClient => ({
  config: plansClient("https://api.stripe.com").config,
  createSubscriptionCheckout: async (r) =>
    ({ id: `cs_test_${r.checkoutId.replaceAll("-", "")}`, url: "https://checkout.stripe.test/plan" }),
  createPortalSession: async () => ({ url: "https://billing.stripe.test/p/session" }),
});

export const unix = (at: Date) => Math.floor(at.getTime() / 1000);

export function subscription(i: {
  id: string; customer: string; tenantId: string; checkoutId?: string; status: string; at: Date;
  plan?: HubPlan; interval?: PlanInterval; founding?: boolean; lookupKey?: string | null; extraConnections?: number;
  trialEnd?: Date | null; endedAt?: Date | null;
}): FakeSubscription {
  const key = i.lookupKey !== undefined ? i.lookupKey : planLookupKey(i.plan ?? "studio", i.interval ?? "month", i.founding ?? false);
  const end = unix(i.at) + 30 * 86_400, ts = (d?: Date | null) => (d ? unix(d) : null);
  const item = (id: string, price: string, lookup_key: string | null, quantity: number) =>
    ({ id, quantity, price: { id: price, lookup_key }, current_period_end: end });
  return {
    id: i.id, object: "subscription", customer: i.customer, status: i.status,
    metadata: { zs_tenant: i.tenantId, ...(i.checkoutId ? { zs_checkout: i.checkoutId } : {}) },
    items: { object: "list", data: [item(`si_${i.id.slice(4)}`, `price_${key ?? "unknown"}`, key, 1),
      ...(i.extraConnections ? [item(`si_add_${i.id.slice(4)}`, "price_hub_connection_month",
        "hub_connection_month", i.extraConnections)] : [])] },
    start_date: unix(i.at), created: unix(i.at), trial_end: ts(i.trialEnd),
    ended_at: ts(i.endedAt), canceled_at: ts(i.endedAt), cancel_at_period_end: false,
  };
}
