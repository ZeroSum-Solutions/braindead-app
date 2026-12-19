// Hub plans (plans.md PL-1, PL-4..PL-8, PL-11, PL-15, PL-19, PL-22, PL-26, PL-27).
import {
  ALL_PLAN_PRICE_KEYS, billingPlanSchema, Conflict, ENTITLED_PLAN_STATUSES, EXTRA_CONNECTION_PRICE, NotFound,
  PLAN_ADDON_LOOKUP_KEY, PLAN_CATALOG, PLAN_CHECKOUT_CREATE_ACTION, planCheckoutCommandSchema, planCheckoutSchema,
  planFeatures, planLookupKey, ValidationFailed,
  type ActionCommand, type ActionResult, type BillingPlan, type BillingProvider, type HubPlan,
  type PlanCatalogEntry, type PlanCheckout, type PlanFeatureKind, type PlanInterval, type PlanStatus,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { parseOrFail } from "../crm/rows.js";
import { currentTenant } from "../booking/create.js";
import { activeGrant, isReadOnly, lockTenantPlan, planLimits } from "./plan-gate.js";
import { planFeatureFacts, planFeatureSwitches, type PlanFeatureDeploy, type PlanFeatureFacts } from "./plan-features.js";
import type { StripePlansClient } from "./plan-stripe.js";
import {
  advisoryLock, CHECKOUT_LIFETIME_MS, CHECKOUT_RETRY_LIMIT_MS, has, iso, isOtherProvider,
  notStripe, one, rememberUrl, runCheckout,
} from "./shared.js";

export const PLAN_CHECKOUT_LIFETIME_MS = CHECKOUT_LIFETIME_MS;
export const PLAN_CHECKOUT_RETRY_LIMIT_MS = CHECKOUT_RETRY_LIMIT_MS;
export const FOUNDING_LIMIT = 25;
export const PLAN_PRICE_KEYS = ALL_PLAN_PRICE_KEYS;
export interface PlanTerms { readonly prices: Readonly<Record<string, string>>; readonly returnUrl: string; readonly trialDays: number }
export type PlanDispatchConfig = { readonly plans?: PlanTerms };
interface CheckoutRow {
  id: string; plan: HubPlan; plan_interval: PlanInterval; extra_connections: number;
  founding: boolean; trial_days: number; status: PlanCheckout["status"]; created_at: Date;
}
const CHECKOUT_COLS = "id, plan, plan_interval, extra_connections, founding, trial_days, status, created_at";
const checkoutFromRow = (r: CheckoutRow): PlanCheckout => planCheckoutSchema.parse({
  id: r.id, plan: r.plan, interval: r.plan_interval, extraConnections: r.extra_connections,
  founding: r.founding, trialDays: r.trial_days, status: r.status, createdAt: r.created_at.toISOString(),
});
interface TenantPlanRow {
  billing_provider: BillingProvider; plan: HubPlan | null; plan_interval: PlanInterval | null; founding: boolean;
  status: PlanStatus; extra_connections: number; stripe_customer_id: string | null; trial_end: Date | null;
  current_period_end: Date | null; cancel_at_period_end: boolean; trial_used: boolean; founding_invite: boolean;
  payment_failed_at: Date | null; read_only_after: Date | null; shopify_shop_domain: string | null;
  granted_plan: HubPlan | null; granted_until: Date | null; free_tier: boolean;
}
const PLAN_COLS = `billing_provider, plan, plan_interval, founding, status, extra_connections, stripe_customer_id, trial_end,
  current_period_end, cancel_at_period_end, trial_used, founding_invite, payment_failed_at, read_only_after,
  shopify_shop_domain, granted_plan, granted_until, free_tier`;
const tenantPlan = async (tx: Transaction, tid: string) =>
  (await one<TenantPlanRow>(tx, `SELECT ${PLAN_COLS} FROM tenant_plans WHERE tenant_id=$1`, [tid])) ?? null;

export const planCheckoutHandler: ActionHandler<PlanDispatchConfig> = {
  async resolveTarget(tx, target) {
    if (target.type !== "plan_checkout") throw new ValidationFailed("Plan checkouts require a plan_checkout target");
    const tenantId = await currentTenant(tx);
    return tenantId && tenantId === target.tenantId ? { tenantId, type: "plan_checkout", id: target.id } : null;
  },
  async handle({ tx, command, binding, now, config }) {
    const { payload } = parseOrFail(planCheckoutCommandSchema, command);
    if (command.target.id !== payload.checkoutId) throw new ValidationFailed("Target must name the checkout");
    const terms = config.plans;
    if (!terms) throw new NotFound();
    if (payload.extraConnections > 0 && payload.interval !== "month")
      throw new ValidationFailed("Extra connections are monthly; choose a monthly plan to add them");
    await lockTenantPlan(tx, binding.tenantId);
    const row = await tenantPlan(tx, binding.tenantId);
    if (row && row.billing_provider !== "stripe") throw notStripe();
    if (await has(tx, `SELECT 1 FROM plan_subscriptions WHERE tenant_id=$1 AND provider='stripe' AND plan IS NULL
      AND status NOT IN ('canceled','unpaid','incomplete_expired','paused') LIMIT 1`, [binding.tenantId]))
      throw new Conflict("A subscription with an unknown price is being reconciled; no new checkout until it is",
        { reason: "plan_price_hold" });
    if (row && ENTITLED_PLAN_STATUSES.includes(row.status))
      throw new Conflict("The business already has a plan; change it in billing", { reason: "plan_exists" });
    const open = await one<{ id: string; checkout_url: string | null }>(tx, `SELECT id, checkout_url FROM plan_checkouts
      WHERE tenant_id=$1 AND status='pending' AND created_at > $2 ORDER BY created_at DESC LIMIT 1`,
    [binding.tenantId, new Date(now.getTime() - PLAN_CHECKOUT_LIFETIME_MS)]);
    if (open) throw new Conflict("Another checkout is still open",
      { reason: "checkout_open", ...(open.checkout_url ? { checkoutUrl: open.checkout_url } : {}) });
    const founding = Boolean(row?.founding_invite) && PLAN_CATALOG[payload.plan].foundingPrices !== null;
    const planPrice = terms.prices[planLookupKey(payload.plan, payload.interval, founding)];
    const addonPrice = payload.extraConnections > 0 ? terms.prices[PLAN_ADDON_LOOKUP_KEY] : null;
    if (!planPrice || addonPrice === undefined) throw new NotFound();
    const join = terms.returnUrl.includes("?") ? "&" : "?";
    const ins = (await one<CheckoutRow>(tx, `INSERT INTO plan_checkouts (tenant_id, id, plan, plan_interval, extra_connections,
        founding, plan_price_id, addon_price_id, trial_days, stripe_customer_id,
        success_url, cancel_url, created_by, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING ${CHECKOUT_COLS}`,
    [binding.tenantId, payload.checkoutId, payload.plan, payload.interval, payload.extraConnections, founding, planPrice,
      addonPrice, row?.trial_used ? 0 : terms.trialDays, row?.stripe_customer_id ?? null,
      `${terms.returnUrl}${join}checkout=success`, `${terms.returnUrl}${join}checkout=cancelled`, binding.actorId, now]))!;
    return { result: { ...checkoutFromRow(ins) } };
  },
};
export const planHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [PLAN_CHECKOUT_CREATE_ACTION]: planCheckoutHandler as ActionHandler,
});

interface StoredCheckout {
  readonly checkout: PlanCheckout; readonly checkoutUrl: string | null; readonly billingProvider: string;
  readonly request: {
    readonly planPriceId: string; readonly addonPriceId: string | null; readonly customerId: string | null;
    readonly successUrl: string; readonly cancelUrl: string;
  };
}
export async function getStoredCheckout(tx: Transaction, tenantId: string, checkoutId: string): Promise<StoredCheckout | null> {
  const r = await one<CheckoutRow & {
    plan_price_id: string; addon_price_id: string | null; stripe_customer_id: string | null;
    success_url: string; cancel_url: string; checkout_url: string | null; billing_provider: string | null;
  }>(tx, `SELECT ${CHECKOUT_COLS.split(",").map((c) => `c.${c.trim()}`).join(", ")}, c.plan_price_id, c.addon_price_id,
    c.stripe_customer_id, c.success_url, c.cancel_url, c.checkout_url, p.billing_provider
    FROM plan_checkouts c LEFT JOIN tenant_plans p ON p.tenant_id=c.tenant_id WHERE c.tenant_id=$1 AND c.id=$2`, [tenantId, checkoutId]);
  return r ? {
    checkout: checkoutFromRow(r), checkoutUrl: r.checkout_url, billingProvider: r.billing_provider ?? "stripe",
    request: {
      planPriceId: r.plan_price_id, addonPriceId: r.addon_price_id, customerId: r.stripe_customer_id,
      successUrl: r.success_url, cancelUrl: r.cancel_url,
    },
  } : null;
}
export const rememberPlanCheckoutUrl = rememberUrl("plan_checkouts");

export async function startPlanCheckout(i: {
  readonly command: ActionCommand; readonly dispatch: (c: ActionCommand) => Promise<ActionResult>;
  readonly read: (id: string) => Promise<StoredCheckout | null>; readonly remember: (id: string, url: string) => Promise<void>;
  readonly stripe: StripePlansClient; readonly tenantId: string; readonly now: Date; readonly signal?: AbortSignal;
}): Promise<{ checkout: PlanCheckout; checkoutUrl: string }> {
  const parsed = parseOrFail(planCheckoutCommandSchema, i.command);
  const { item, checkoutUrl } = await runCheckout({
    command: parsed, dispatch: i.dispatch, read: () => i.read(parsed.payload.checkoutId), item: (f) => f.checkout,
    remember: i.remember, now: i.now, closedReason: "checkout_closed", missingMessage: "The checkout is not available",
    expiredMessage: "This checkout can no longer be used; start a new one",
    create: (f, c, expiresAt) => i.stripe.createSubscriptionCheckout(
      { tenantId: i.tenantId, checkoutId: c.id, ...f.request, extraConnections: c.extraConnections, trialDays: c.trialDays, expiresAt },
      i.signal ? { signal: i.signal } : {}),
  });
  return { checkout: item, checkoutUrl };
}

export async function portalCustomer(tx: Transaction, tenantId: string): Promise<string> {
  if (await isOtherProvider(tx, tenantId)) throw notStripe();
  const row = await one<{ stripe_customer_id: string | null }>(
    tx, "SELECT stripe_customer_id FROM tenant_plans WHERE tenant_id=$1", [tenantId]);
  if (!row?.stripe_customer_id) throw new Conflict("There is no billing account yet; choose a plan first", { reason: "no_customer" });
  return row.stripe_customer_id;
}

/** PL-15, PL-19, C-29: validates both handles strictly so "." and ".." are rejected. */
export function shopifyPricingUrl(store: string | null | undefined, appHandle: string | null | undefined): string | null {
  const h = store?.replace(/\.myshopify\.com$/, "");
  if (!h || !appHandle || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(h) || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(appHandle)) return null;
  return `https://admin.shopify.com/store/${h}/charges/${appHandle}/pricing_plans`;
}

const offer = (e: PlanCatalogEntry, founding: boolean, facts: Readonly<Record<PlanFeatureKind, PlanFeatureFacts>> | null) => ({
  plan: e.plan, name: e.name, prices: { ...e.prices },
  foundingPrices: founding && e.foundingPrices ? { ...e.foundingPrices } : null, limits: { ...e.limits },
  ...(facts ? { features: planFeatures(e.limits, planFeatureSwitches(facts, false, e.limits)) } : {}),
});

export async function getBillingPlan(tx: Transaction, tenantId: string, i: {
  readonly now: Date; readonly trialDays: number; readonly checkoutEnabled: boolean;
  readonly shopifyAppHandle?: string | null; readonly features?: boolean;
  readonly freeTier?: boolean; readonly deploy?: PlanFeatureDeploy;
}): Promise<BillingPlan> {
  const row = await tenantPlan(tx, tenantId);
  const [invited, stripe] = [Boolean(row?.founding_invite), (row?.billing_provider ?? "stripe") === "stripe"];
  const [granted, limits, readOnly] = [activeGrant(row, i.now), planLimits(row, i.now), isReadOnly(row, i.now)];
  const facts = i.features ? await planFeatureFacts(tx, tenantId, i.now, i.deploy ?? { voiceWebhook: false }) : null;
  const switches = facts ? planFeatureSwitches(facts, readOnly) : null;
  return billingPlanSchema.parse({
    billingProvider: row?.billing_provider ?? "stripe", status: row?.status ?? "none", plan: row?.plan ?? null,
    interval: row?.plan_interval ?? null, founding: row?.founding ?? false, foundingInvite: invited,
    extraConnections: row?.extra_connections ?? 0, trialEnd: iso(row?.trial_end),
    currentPeriodEnd: iso(row?.current_period_end), cancelAtPeriodEnd: row?.cancel_at_period_end ?? false,
    trialAvailable: stripe && !(row?.trial_used ?? false) && i.trialDays > 0,
    trialDays: stripe && !(row?.trial_used ?? false) ? i.trialDays : 0,
    paymentFailedAt: iso(row?.payment_failed_at), readOnlyAfter: iso(row?.read_only_after), readOnly, limits,
    ...(switches ? { features: planFeatures(limits, switches), ...(i.freeTier ? { freeTier: row?.free_tier ?? false } : {}) } : {}),
    catalog: (Object.values(PLAN_CATALOG) as PlanCatalogEntry[]).map((e) => offer(e, invited, facts)),
    extraConnectionPrice: EXTRA_CONNECTION_PRICE, currency: "usd", checkoutEnabled: i.checkoutEnabled && stripe,
    portalEnabled: i.checkoutEnabled && stripe && Boolean(row?.stripe_customer_id),
    shopifyManageUrl: row?.billing_provider === "shopify" ? shopifyPricingUrl(row.shopify_shop_domain, i.shopifyAppHandle) : null,
    ...(granted ? { grant: { source: "grant", plan: granted, grantedUntil: iso(row?.granted_until) } } : {}),
  });
}

export async function setFoundingInvite(
  tx: Transaction, i: { readonly tenantId: string; readonly invited: boolean; readonly now: Date },
): Promise<{ invited: boolean; counted: number }> {
  await advisoryLock(tx, "plan:founding-cap");
  await lockTenantPlan(tx, i.tenantId);
  const counted = (await one<{ n: number }>(tx,
    "SELECT count(*)::int AS n FROM tenant_plans WHERE (founding_invite OR founding_started_at IS NOT NULL) AND tenant_id <> $1",
    [i.tenantId]))!.n;
  const started = await has(tx, "SELECT 1 FROM tenant_plans WHERE tenant_id=$1 AND founding_started_at IS NOT NULL", [i.tenantId]);
  if (i.invited && counted >= FOUNDING_LIMIT) throw new Conflict("All founding places are taken", { reason: "founding_full" });
  await tx.query(`INSERT INTO tenant_plans (tenant_id, founding_invite, created_at, updated_at) VALUES ($1,$2,$3,$3)
    ON CONFLICT (tenant_id) DO UPDATE SET founding_invite=EXCLUDED.founding_invite, updated_at=EXCLUDED.updated_at`,
  [i.tenantId, i.invited, i.now]);
  return { invited: i.invited, counted: counted + (i.invited || started ? 1 : 0) };
}
