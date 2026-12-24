import { z } from "zod";
import {
  actionOutSchema, cmdSchema, httpsUrl, idSchema, int, intRange, nonnegInt, obj, sha256Schema, tenantCmdSchema,
} from "./primitives.js";
import type { FollowUpStopReason } from "./agents.js";

/** Hub plan subscriptions (plans.md PL-1..PL-29). */
export const PLAN_CHECKOUT_CREATE_ACTION = "plan.checkout.create";
export const TESTER_CODE_REDEEM_ACTION = "plan.tester_code.redeem";
export const hubPlanSchema = z.enum(["solo", "studio", "pro"]);
export type HubPlan = z.infer<typeof hubPlanSchema>;
export const planIntervalSchema = z.enum(["month", "year"]);
export type PlanInterval = z.infer<typeof planIntervalSchema>;

const limitsSchema = obj({
  seats: int, bookableResources: int, managedConnections: int, automationTokens: int,
  modelAgents: z.boolean(), voice: z.boolean(), agentDailyCapCents: int, emailsPerMonth: int,
});
export type PlanLimits = z.infer<typeof limitsSchema>;
export interface PlanCatalogEntry {
  readonly plan: HubPlan; readonly name: string; readonly prices: Readonly<Record<PlanInterval, number>>;
  readonly foundingPrices: Readonly<Record<PlanInterval, number>> | null; readonly limits: PlanLimits;
}
const mkLimits = (
  seats: number, bookableResources: number, managedConnections: number, automationTokens: number,
  modelAgents: boolean, voice: boolean, agentDailyCapCents: number, emailsPerMonth: number,
): PlanLimits => ({
  seats, bookableResources, managedConnections, automationTokens, modelAgents, voice, agentDailyCapCents, emailsPerMonth,
});
export const PLAN_CATALOG: Readonly<Record<HubPlan, PlanCatalogEntry>> = Object.freeze({
  solo: { plan: "solo", name: "Solo", prices: { month: 4_900, year: 49_000 }, foundingPrices: null,
    limits: mkLimits(2, 1, 1, 0, true, false, 100, 1_000) },
  studio: { plan: "studio", name: "Studio", prices: { month: 9_900, year: 99_000 },
    foundingPrices: { month: 6_900, year: 69_000 }, limits: mkLimits(6, 3, 3, 2, true, false, 100, 4_000) },
  pro: { plan: "pro", name: "Pro", prices: { month: 19_900, year: 199_000 },
    foundingPrices: { month: 13_900, year: 139_000 }, limits: mkLimits(15, 10, 10, 10, true, true, 300, 15_000) },
});
export const FREE_PLAN_LIMITS: PlanLimits = Object.freeze(mkLimits(1, 1, 1, 1, false, false, 5, 100));
/** PL-29: what a tester code gives, with no card. */
export const TESTER_GRANT = Object.freeze({ plan: "solo", days: 14 } as const);
export const EMAIL_ALLOWANCE_WINDOW_DAYS = 30;
export const planModelCapMicros = (limits: PlanLimits) => limits.agentDailyCapCents * 10_000;
/** What all agents of one company may spend on model calls in 24 hours, in USD cents (agents.md G-22). */
export const COMPANY_DAILY_BUDGET_CENTS: Readonly<Record<HubPlan | "free" | "comped", number>> = Object.freeze({
  free: 5, solo: 100, studio: 100, pro: 300, comped: 300,
});
export const companyDailyBudgetMicros = (standing: HubPlan | "free" | "comped") => COMPANY_DAILY_BUDGET_CENTS[standing] * 10_000;

export const PLAN_FEATURE_KINDS = ["appointment_reminder", "review_request", "inquiry_followup", "missed_call_textback"] as const;
export const planFeatureKindSchema = z.enum(PLAN_FEATURE_KINDS);
export type PlanFeatureKind = z.infer<typeof planFeatureKindSchema>;
export const PLAN_FEATURE_OFF_REASONS = [
  "read_only", "not_running", "paused", "disabled", "stopped", "quiet_hours", "no_budget", "not_approved", "missing_setup",
] as const;
export type PlanFeatureOffReason = (typeof PLAN_FEATURE_OFF_REASONS)[number];
export type PlanFeatureSwitch = "on" | PlanFeatureOffReason;
export const PLAN_FEATURE_BLOCKS = ["global_killed", "disabled", "tenant_killed", "quiet_hours", "cost_cap", "company_budget"] as const;
export type PlanFeatureBlock = (typeof PLAN_FEATURE_BLOCKS)[number];
export const planFeatureBlock = (reason: FollowUpStopReason | null): PlanFeatureBlock | null =>
  reason !== null && (PLAN_FEATURE_BLOCKS as readonly string[]).includes(reason) ? (reason as PlanFeatureBlock) : null;
const BLOCK_REASONS: Readonly<Record<PlanFeatureBlock, PlanFeatureOffReason>> = Object.freeze({
  global_killed: "paused", disabled: "disabled", tenant_killed: "stopped", quiet_hours: "quiet_hours", cost_cap: "no_budget",
  company_budget: "no_budget",
});
interface PlanFeatureInputs {
  readonly readOnly: boolean; readonly running: boolean; readonly blockedBy: PlanFeatureBlock | null;
  readonly approved: boolean; readonly equipped: boolean;
}
/** PL-26 precedence order shared by core and demo. */
export const planFeatureSwitch = (i: PlanFeatureInputs): PlanFeatureSwitch =>
  i.readOnly ? "read_only" : !i.running ? "not_running" : i.blockedBy !== null ? BLOCK_REASONS[i.blockedBy]
    : !i.approved ? "not_approved" : !i.equipped ? "missing_setup" : "on";

export const PLAN_RUNNERS = ["followup", "templated", "delivery_email", "delivery_sms"] as const;
export const planRunnerSchema = z.enum(PLAN_RUNNERS);
export type PlanRunner = z.infer<typeof planRunnerSchema>;
export const planFeatureRunners = (kind: PlanFeatureKind, channel: "email" | "sms" | null): readonly PlanRunner[] => {
  if (kind === "inquiry_followup") return ["followup"];
  if (kind === "missed_call_textback") return ["delivery_sms"];
  return channel === null ? ["templated"] : ["templated", channel === "sms" ? "delivery_sms" : "delivery_email"];
};

type FlagLimit = { [K in keyof PlanLimits]: PlanLimits[K] extends boolean ? K : never }[keyof PlanLimits];
interface PlanFeatureDefinition { readonly kind: PlanFeatureKind; readonly label: string; readonly limit: FlagLimit | null }
export const PLAN_FEATURES: readonly PlanFeatureDefinition[] = Object.freeze([
  { kind: "appointment_reminder", label: "Appointment reminders", limit: null },
  { kind: "review_request", label: "Review requests", limit: null },
  { kind: "inquiry_followup", label: "Agents that draft with AI", limit: "modelAgents" },
  { kind: "missed_call_textback", label: "Missed-call text back", limit: "voice" },
]);
export const planHoldsFeature = (limits: PlanLimits | null, feature: PlanFeatureDefinition) =>
  limits === null || feature.limit === null || limits[feature.limit];
export const planFeatureSchema = obj({
  kind: planFeatureKindSchema, label: z.string(), state: z.enum(["included", "off"]),
  offReason: z.enum(PLAN_FEATURE_OFF_REASONS).nullable(),
});
export type PlanFeature = z.infer<typeof planFeatureSchema>;
export const planFeatures = (
  limits: PlanLimits | null, switches: Readonly<Record<PlanFeatureKind, PlanFeatureSwitch>>,
): PlanFeature[] => PLAN_FEATURES.filter((f) => planHoldsFeature(limits, f)).map((f) => ({
  kind: f.kind, label: f.label, state: switches[f.kind] === "on" ? "included" : "off",
  offReason: switches[f.kind] === "on" ? null : switches[f.kind] as PlanFeatureOffReason,
}));

export const FREE_SITE_PUBLISHES_PER_DAY = 20;
export const PLAN_SITE_PUBLISHES_PER_DAY: Readonly<Record<HubPlan, number>> = Object.freeze({ solo: 100, studio: 200, pro: 500 });
export const HELD_PLAN: HubPlan = "solo";
export const HELD_PLAN_INTERVAL: PlanInterval = "month";
export const EXTRA_CONNECTION_PRICE = 1_000;
export const MAX_EXTRA_CONNECTIONS = 20;
export const PLAN_ADDON_LOOKUP_KEY = "hub_connection_month";
export const planLookupKey = (plan: HubPlan, interval: PlanInterval, founding: boolean) =>
  `hub_${plan}${founding ? "_founding" : ""}_${interval}`;
interface PlanPrice { readonly plan: HubPlan; readonly interval: PlanInterval; readonly founding: boolean }
export const PLAN_LOOKUP_KEYS: Readonly<Record<string, PlanPrice>> = Object.freeze(Object.fromEntries(
  (Object.values(PLAN_CATALOG) as PlanCatalogEntry[]).flatMap((e) => (["month", "year"] as const).flatMap((interval) => [
    [planLookupKey(e.plan, interval, false), { plan: e.plan, interval, founding: false }] as const,
    ...(e.foundingPrices ? [[planLookupKey(e.plan, interval, true), { plan: e.plan, interval, founding: true }] as const] : []),
  ]))));
export const ALL_PLAN_PRICE_KEYS: readonly string[] = Object.freeze([...Object.keys(PLAN_LOOKUP_KEYS), PLAN_ADDON_LOOKUP_KEY].sort());

export const billingProviderSchema = z.enum(["stripe", "shopify"]);
export type BillingProvider = z.infer<typeof billingProviderSchema>;
export const planStatusSchema = z.enum([
  "none", "trialing", "active", "past_due", "unpaid", "canceled", "incomplete", "incomplete_expired", "paused",
]);
export type PlanStatus = z.infer<typeof planStatusSchema>;
export const ENTITLED_PLAN_STATUSES: readonly PlanStatus[] = Object.freeze(["trialing", "active", "past_due"]);
const extraConn = intRange(0, MAX_EXTRA_CONNECTIONS);
export const startPlanCheckoutRequestSchema = obj({
  plan: hubPlanSchema, interval: planIntervalSchema, extraConnections: extraConn.default(0),
}).refine((r) => r.extraConnections === 0 || r.interval === "month",
  { message: "Extra connections are monthly; choose a monthly plan to add them", path: ["extraConnections"] });
export type StartPlanCheckoutRequest = z.input<typeof startPlanCheckoutRequestSchema>;
export const planCheckoutInputSchema = obj({
  checkoutId: idSchema, plan: hubPlanSchema, interval: planIntervalSchema, extraConnections: extraConn,
});
export const planCheckoutCommandSchema = cmdSchema(PLAN_CHECKOUT_CREATE_ACTION, "plan_checkout", planCheckoutInputSchema);
export const planCheckoutSchema = obj({
  id: idSchema, plan: hubPlanSchema, interval: planIntervalSchema, extraConnections: nonnegInt,
  founding: z.boolean(), trialDays: nonnegInt, status: z.enum(["pending", "completed", "expired"]), createdAt: z.iso.datetime(),
});
export type PlanCheckout = z.infer<typeof planCheckoutSchema>;
export const startPlanCheckoutResponseSchema = obj({ checkout: planCheckoutSchema, checkoutUrl: httpsUrl() });
export type StartPlanCheckoutResponse = z.infer<typeof startPlanCheckoutResponseSchema>;

/** PL-29: 16 characters, 80 random bits, without I, O, 0 and 1. */
export const TESTER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const TESTER_CODE_LENGTH = 16;
/** Case, spaces and dashes do not matter when a code is typed. The message never repeats the code. */
export const testerCodeSchema = z.string().max(100).transform((v) => v.replace(/[\s\p{Pd}]+/gu, "").toUpperCase())
  .pipe(z.string().regex(/^[A-HJ-NP-Z2-9]{16}$/, "A tester code has 16 letters and digits"));
export const redeemTesterCodeRequestSchema = obj({ code: testerCodeSchema });
export type RedeemTesterCodeRequest = z.input<typeof redeemTesterCodeRequestSchema>;
/** The action never holds the code: the API hashes it first. */
export const redeemTesterCodeInputSchema = obj({ codeHash: sha256Schema });
export const redeemTesterCodeCommandSchema =
  tenantCmdSchema(TESTER_CODE_REDEEM_ACTION, "tenant_plan", redeemTesterCodeInputSchema);
export const testerGrantSchema = obj({ plan: z.literal(TESTER_GRANT.plan), grantedUntil: z.iso.datetime() });
export const redeemTesterCodeResponseSchema = actionOutSchema(testerGrantSchema);
export type RedeemTesterCodeResponse = z.infer<typeof redeemTesterCodeResponseSchema>;

export const billingPortalResponseSchema = obj({ url: httpsUrl() });
export type BillingPortalResponse = z.infer<typeof billingPortalResponseSchema>;

const pricesSchema = obj({ month: int, year: int });
const offerSchema = obj({
  plan: hubPlanSchema, name: z.string(), prices: pricesSchema, foundingPrices: pricesSchema.nullable(),
  limits: limitsSchema, features: z.array(planFeatureSchema).optional(),
});
/** `tester`: a tester code gave it (PL-29), so the plan page keeps offering the paid plans. */
export const planGrantSchema = obj({ source: z.enum(["grant", "tester"]), plan: hubPlanSchema, grantedUntil: z.iso.datetime().nullable() });
export const billingPlanSchema = obj({
  billingProvider: billingProviderSchema, status: planStatusSchema, plan: hubPlanSchema.nullable(),
  interval: planIntervalSchema.nullable(), founding: z.boolean(), foundingInvite: z.boolean(),
  extraConnections: nonnegInt, trialEnd: z.iso.datetime().nullable(), currentPeriodEnd: z.iso.datetime().nullable(),
  cancelAtPeriodEnd: z.boolean(), trialAvailable: z.boolean(), trialDays: intRange(0, 30),
  paymentFailedAt: z.iso.datetime().nullable(), readOnlyAfter: z.iso.datetime().nullable(), readOnly: z.boolean(),
  limits: limitsSchema.nullable(), features: z.array(planFeatureSchema).optional(), freeTier: z.boolean().optional(),
  catalog: z.array(offerSchema), extraConnectionPrice: int, currency: z.literal("usd"),
  checkoutEnabled: z.boolean(), portalEnabled: z.boolean(), shopifyManageUrl: httpsUrl().nullable(),
  grant: planGrantSchema.optional(),
});
export type BillingPlan = z.infer<typeof billingPlanSchema>;
