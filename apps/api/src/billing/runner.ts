// M5 billing worker runner (stripe.md S-8; plans.md PL-18).
import { createBillingWorker, type BillingWorker, type ShopifySyncSummary, type StripeSubscriptionReader } from "@zs/core";
import type { Pool } from "pg";
import { serviceOf } from "../delivery/worker-kit.js";

export interface BillingRunSummary {
  readonly passes: number; readonly claimed: number; readonly outcomes: Record<string, number>;
  readonly budgetSpent: boolean; readonly shopify?: ShopifySyncSummary | null;
}
export interface ShopifyPass { runOnce(options: { readonly deadline?: Date }): Promise<ShopifySyncSummary> }

export const createBillingWorkerFromPool = (deps: {
  readonly pool: Pool; readonly clock: { now(): Date }; readonly generateId: () => string;
  readonly report?: (e: { readonly eventId: string; readonly type: string; readonly outcome: string }) => void;
  readonly subscriptions?: StripeSubscriptionReader; readonly planGraceDays?: number;
}): BillingWorker => createBillingWorker({
  service: serviceOf(deps.pool), clock: deps.clock, generateId: deps.generateId,
  ...(deps.report ? { report: deps.report } : {}),
  ...(deps.subscriptions ? { subscriptions: deps.subscriptions } : {}),
  ...(deps.planGraceDays === undefined ? {} : { config: { planGraceDays: deps.planGraceDays } }),
});

export function createBillingRunner(input: {
  readonly worker: BillingWorker; readonly clock: { now(): Date };
  readonly budgetMs: number; readonly claimLimit: number; readonly shopify?: ShopifyPass;
}) {
  const { worker, clock, budgetMs, claimLimit } = input;
  return {
    async run(): Promise<BillingRunSummary> {
      const started = clock.now().getTime(), deadline = new Date(started + budgetMs);
      const outcomes: Record<string, number> = {};
      let passes = 0, claimed = 0, budgetSpent = false;
      for (;;) {
        if (passes > 0 && clock.now().getTime() - started >= budgetMs) { budgetSpent = true; break; }
        const pass = await worker.runOnce(claimLimit, { deadline });
        passes += 1; claimed += pass.claimed;
        for (const [k, n] of Object.entries(pass.outcomes)) outcomes[k] = (outcomes[k] ?? 0) + n;
        if (pass.claimed < claimLimit) break;
      }
      if (!input.shopify) return { passes, claimed, outcomes, budgetSpent };
      const shopify = budgetSpent || clock.now().getTime() >= deadline.getTime() ? null : await input.shopify.runOnce({ deadline });
      return { passes, claimed, outcomes, budgetSpent, shopify };
    },
  };
}
export type BillingRunner = ReturnType<typeof createBillingRunner>;
