// Billing runner env (stripe.md S-8, S-9; plans.md PL-13, PL-20). Never reads process.env.
import { z } from "zod";
import { shopifyBillingConfigSchema, type ShopifyBillingConfig } from "@zs/core";
import {
  assertCronBudgetFits, assertPinnedTls, caCertSchema, parseCronSwitch, workerBudget, type CronEnv,
} from "../delivery/worker-kit.js";
import { int } from "../env-schema.js";

const { budget, interval } = workerBudget(30_000);
const onSchema = z.object({
  BILLING_DATABASE_URL: z.string().min(1), DATABASE_CA_CERT: caCertSchema,
  BILLING_CLAIM_LIMIT: int(1, 500).default(50), BILLING_RUN_BUDGET_MS: budget, BILLING_INTERVAL_MS: interval,
  BILLING_STRIPE_KEY: z.string().regex(/^rk_(test|live)_[A-Za-z0-9]{8,250}$/, "must be a Stripe restricted key").optional(),
  BILLING_STRIPE_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  BILLING_PLAN_GRACE_DAYS: int(1, 30).default(7), BILLING_SHOPIFY_SYNC_LIMIT: int(1, 100).default(20),
});

const SHOPIFY_REQ = [
  "BILLING_SHOPIFY_PARTNER_ID", "BILLING_SHOPIFY_PARTNER_TOKEN", "BILLING_SHOPIFY_APP_ID", "BILLING_SHOPIFY_PLAN_HANDLES",
] as const;
const SHOPIFY_OPT = ["BILLING_SHOPIFY_API_VERSION", "BILLING_SHOPIFY_BASE_URL", "BILLING_SHOPIFY_SYNC_LIMIT"] as const;

function parseShopify(src: Readonly<Record<string, string | undefined>>): ShopifyBillingConfig | null {
  const set = SHOPIFY_REQ.filter((n) => src[n] !== undefined), opt = SHOPIFY_OPT.filter((n) => src[n] !== undefined);
  if (set.length === 0) {
    if (opt.length > 0) throw new Error(`Invalid environment: ${opt.join(", ")} needs ${SHOPIFY_REQ.join(", ")}`);
    return null;
  }
  if (set.length < SHOPIFY_REQ.length) {
    const missing = SHOPIFY_REQ.filter((n) => !set.includes(n)).join(", ");
    throw new Error(`Invalid environment: the Shopify pass needs all of ${SHOPIFY_REQ.join(", ")}; missing ${missing}`);
  }
  let planHandles: unknown;
  try { planHandles = JSON.parse(src.BILLING_SHOPIFY_PLAN_HANDLES!); }
  catch { throw new Error("Invalid environment: BILLING_SHOPIFY_PLAN_HANDLES is not JSON"); }
  const parsed = shopifyBillingConfigSchema.safeParse({
    partnerId: src.BILLING_SHOPIFY_PARTNER_ID, token: src.BILLING_SHOPIFY_PARTNER_TOKEN, appId: src.BILLING_SHOPIFY_APP_ID,
    planHandles,
    ...(src.BILLING_SHOPIFY_API_VERSION === undefined ? {} : { apiVersion: src.BILLING_SHOPIFY_API_VERSION }),
    ...(src.BILLING_SHOPIFY_BASE_URL === undefined ? {} : { baseUrl: src.BILLING_SHOPIFY_BASE_URL }),
  });
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "value"}: ${i.path[0] === "token" ? "invalid" : i.message}`).join("; ");
    throw new Error(`Invalid environment: BILLING_SHOPIFY_ ${msg}`);
  }
  return parsed.data;
}

export interface BillingRunnerEnv {
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly claimLimit: number; readonly budgetMs: number; readonly intervalMs: number;
  readonly stripeReader: { readonly secretKey: string; readonly baseUrl?: string } | null;
  readonly planGraceDays: number;
  readonly shopify: { readonly reader: ShopifyBillingConfig; readonly syncLimit: number } | null;
}
export type BillingEnv = CronEnv<BillingRunnerEnv>;
export const assertBillingCronFits = (r: BillingRunnerEnv | null) => assertCronBudgetFits("BILLING_RUN_BUDGET_MS", r);

export const parseBillingEnv = (env: Readonly<Record<string, string | undefined>>): BillingEnv =>
  parseCronSwitch(env, "BILLING_WORKER", onSchema, (d, raw) => {
    if (d.BILLING_STRIPE_KEY !== undefined) {
      if (!raw.STRIPE_LIVEMODE)
        throw new Error("Invalid environment: BILLING_STRIPE_KEY needs STRIPE_LIVEMODE (true or false) to check the key's mode");
      if (raw.STRIPE_LIVEMODE !== "true" && raw.STRIPE_LIVEMODE !== "false")
        throw new Error("Invalid environment: STRIPE_LIVEMODE must be true or false");
      if (d.BILLING_STRIPE_KEY.startsWith("rk_live_") !== (raw.STRIPE_LIVEMODE === "true"))
        throw new Error("Invalid environment: STRIPE_LIVEMODE does not match the mode of BILLING_STRIPE_KEY");
    }
    const shopify = parseShopify(raw);
    assertPinnedTls("BILLING_DATABASE_URL", d.BILLING_DATABASE_URL, d.DATABASE_CA_CERT);
    return {
      serviceDatabaseUrl: d.BILLING_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
      claimLimit: d.BILLING_CLAIM_LIMIT, budgetMs: d.BILLING_RUN_BUDGET_MS, intervalMs: d.BILLING_INTERVAL_MS,
      stripeReader: d.BILLING_STRIPE_KEY === undefined ? null : {
        secretKey: d.BILLING_STRIPE_KEY,
        ...(d.BILLING_STRIPE_BASE_URL === undefined ? {} : { baseUrl: d.BILLING_STRIPE_BASE_URL }),
      },
      planGraceDays: d.BILLING_PLAN_GRACE_DAYS,
      shopify: shopify === null ? null : { reader: shopify, syncLimit: d.BILLING_SHOPIFY_SYNC_LIMIT },
    };
  });
