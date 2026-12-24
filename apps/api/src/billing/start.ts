// Builds the billing runner and its service pool (PL-18).
import {
  createShopifyPlanSync, createShopifySubscriptionReader, createStripeSubscriptionReader, eraseExpiredTesterEmails,
} from "@zs/core";
import { asService } from "@zs/db";
import type { Pool } from "pg";
import { serviceOf, withSinglePool } from "../delivery/worker-kit.js";
import type { BillingRunnerEnv } from "./config.js";
import { createBillingRunner, createBillingWorkerFromPool, type BillingRunner } from "./runner.js";

const ALERT_OUTCOMES = new Set(["mismatch", "orphaned", "error", "not_ours", "plan_duplicate", "plan_held"]);

export const startBillingRunner = (
  env: BillingRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string },
): { runner: BillingRunner; pool: Pool } =>
  withSinglePool(env, "zs-billing", "Billing", (pool) => {
    const worker = createBillingWorkerFromPool({
      pool, ...deps, planGraceDays: env.planGraceDays,
      ...(env.stripeReader === null ? {} : { subscriptions: createStripeSubscriptionReader({ config: env.stripeReader }) }),
      report: (event) => { if (ALERT_OUTCOMES.has(event.outcome)) console.warn("Billing worker", event); },
    });
    const shopify = env.shopify === null ? undefined : createShopifyPlanSync({
      service: serviceOf(pool), clock: deps.clock,
      reader: createShopifySubscriptionReader({ config: env.shopify.reader }),
      limit: env.shopify.syncLimit, graceDays: env.planGraceDays,
      report: (event) => console.warn("Billing Shopify pass", event),
    });
    return {
      runner: createBillingRunner({
        worker, clock: deps.clock, budgetMs: env.budgetMs, claimLimit: env.claimLimit, ...(shopify ? { shopify } : {}),
        eraseTesterEmails: () => asService(pool, (tx) => eraseExpiredTesterEmails(tx, deps.clock.now())),
      }),
    };
  });
