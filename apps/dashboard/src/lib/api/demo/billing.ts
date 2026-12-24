/** Demo Hub plan (Studio trial) and wallet; Stripe Checkout and Portal are disabled in demo mode. */
import * as C from "@zs/contracts";
import { ApiError } from "../errors";
import type { WriteOptions } from "../types";
import * as S from "./shared";

/** The code that works in the demo once the business is on the Free allowances (`setFreePlan`). */
export const DEMO_TESTER_CODE = "DEMQTESTERCQDE24";
export interface DemoBillingControls {
  /** A business that signed itself up: on the Free allowances, or fallen back to them with an unpaid plan. */
  setFreePlan(options?: { unpaid?: boolean }): void;
}
export const DEMO_PLAN_OFF = "Demo mode does not open Stripe. Plans and billing work in the live hub.";
export interface DemoBillingOptions {
  clock?: S.DemoClock; latencyMs?: number; wait?: () => Promise<void>;
  idempotent?: S.DemoCtx["idempotent"]; actor?: () => S.DemoActor; switches?: (offer?: C.PlanCatalogEntry) => Promise<Record<C.PlanFeatureKind, C.PlanFeatureSwitch>>;
}
const ALL_OFF: Record<C.PlanFeatureKind, C.PlanFeatureSwitch> = {
  appointment_reminder: "disabled", review_request: "disabled", inquiry_followup: "disabled", missed_call_textback: "disabled",
};

export function createDemoBilling(options: DemoBillingOptions = {}) {
  const clock = S.clockOf(options.clock), wait = options.wait ?? S.createWait(options.latencyMs ?? 0);
  const ahead = (days: number) => S.isoAt(clock.now(), days * S.DAY_MS);
  const stripeOff = async () => { await wait(); throw new ApiError("not_found", DEMO_PLAN_OFF, 404, "NotFound"); };
  const switches = async (offer?: C.PlanCatalogEntry) => (await options.switches?.(offer)) ?? ALL_OFF;
  let free: { unpaid: boolean; grantedUntil: string | null } | null = null;
  const plan = async (): Promise<C.BillingPlan> => {
    const base = await studio();
    if (!free) return base;
    const limits = { ...(free.grantedUntil ? C.PLAN_CATALOG[C.TESTER_GRANT.plan].limits : C.FREE_PLAN_LIMITS) };
    return { ...base, freeTier: true, limits, features: C.planFeatures(limits, await switches()), trialEnd: null, trialAvailable: true, trialDays: 14,
      ...(free.unpaid ? { status: "past_due", currentPeriodEnd: ahead(20), paymentFailedAt: ahead(-9), readOnlyAfter: ahead(-2) }
        : { status: "none", plan: null, interval: null, currentPeriodEnd: null }),
      ...(free.grantedUntil ? { grant: { source: "tester", plan: C.TESTER_GRANT.plan, grantedUntil: free.grantedUntil } } : {}) };
  };
  const studio = async (): Promise<C.BillingPlan> => ({
    billingProvider: "stripe", status: "trialing", plan: "studio", interval: "month", founding: false, foundingInvite: false,
    extraConnections: 0, trialEnd: ahead(9), currentPeriodEnd: ahead(9), cancelAtPeriodEnd: false, trialAvailable: false, trialDays: 0,
    paymentFailedAt: null, readOnlyAfter: null, readOnly: false, limits: { ...C.PLAN_CATALOG.studio.limits },
    features: C.planFeatures(C.PLAN_CATALOG.studio.limits, await switches()),
    catalog: await Promise.all((Object.values(C.PLAN_CATALOG) as C.PlanCatalogEntry[]).map(async (e) => ({
      plan: e.plan, name: e.name, prices: { ...e.prices }, foundingPrices: null,
      limits: { ...e.limits }, features: C.planFeatures(e.limits, await switches(e)),
    }))),
    extraConnectionPrice: C.EXTRA_CONNECTION_PRICE, currency: "usd", checkoutEnabled: false, portalEnabled: false, shopifyManageUrl: null,
  });
  return {
    getBillingPlan: async () => { await wait(); return plan(); },
    getWallet: async () => {
      await wait();
      if (options.actor) S.requireOwner(options.actor);
      return { currency: "usd" as const, balance: 4118, reserved: 250, available: 3868 };
    },
    startPlanCheckout: stripeOff, openBillingPortal: stripeOff,
    redeemTesterCode: async (i: C.RedeemTesterCodeRequest, o: WriteOptions) => {
      if (!free || !options.idempotent) return stripeOff();
      return options.idempotent(C.TESTER_CODE_REDEEM_ACTION, i, o, () => {
        if (options.actor) S.requireOwner(options.actor);
        if (free!.grantedUntil) throw S.conflict("tester_code_used");
        if (i.code !== DEMO_TESTER_CODE) throw S.conflict("tester_code_invalid");
        free!.grantedUntil = ahead(C.TESTER_GRANT.days);
        return { plan: C.TESTER_GRANT.plan, grantedUntil: free!.grantedUntil };
      });
    },
    setFreePlan(o: { unpaid?: boolean } = {}) { free = { unpaid: o.unpaid ?? false, grantedUntil: null }; },
  };
}
