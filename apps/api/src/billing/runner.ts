// M5 billing worker runner (stripe.md S-8; plans.md PL-18).
import { createBillingWorker, type BillingWorker, type ShopifySyncSummary, type StripeSubscriptionReader } from "@zs/core";
import type { Pool } from "pg";
import { defined, serviceOf } from "../delivery/worker-kit.js";

export interface BillingRunSummary {
  readonly passes: number; readonly claimed: number; readonly outcomes: Record<string, number>;
  readonly budgetSpent: boolean; readonly shopify?: ShopifySyncSummary | null; readonly testerEmailsErased?: number;
}
interface ShopifyPass { runOnce(options: { readonly deadline?: Date }): Promise<ShopifySyncSummary> }

export const createBillingWorkerFromPool = (deps: {
  readonly pool: Pool; readonly clock: { now(): Date }; readonly generateId: () => string;
  readonly report?: (e: { readonly eventId: string; readonly type: string; readonly outcome: string }) => void;
  readonly subscriptions?: StripeSubscriptionReader; readonly planGraceDays?: number;
}): BillingWorker => createBillingWorker({
  service: serviceOf(deps.pool), clock: deps.clock, generateId: deps.generateId,
  ...defined({ report: deps.report, subscriptions: deps.subscriptions,
    config: deps.planGraceDays === undefined ? undefined : { planGraceDays: deps.planGraceDays } }),
});

export function createBillingRunner(input: {
  readonly worker: BillingWorker; readonly clock: { now(): Date };
  readonly budgetMs: number; readonly claimLimit: number; readonly shopify?: ShopifyPass;
  /** PL-29: erases the address of a tester code 30 days after it expired unused. Answers how many. */
  readonly eraseTesterEmails?: () => Promise<number>;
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
      const shopify = !input.shopify ? undefined
        : budgetSpent || clock.now().getTime() >= deadline.getTime() ? null : await input.shopify.runOnce({ deadline });
      // Last, so that a failed sweep holds up nothing that bills; it still fails the run.
      const erased = input.eraseTesterEmails ? { testerEmailsErased: await input.eraseTesterEmails() } : {};
      return { passes, claimed, outcomes, budgetSpent, ...(shopify === undefined ? {} : { shopify }), ...erased };
    },
  };
}
export type BillingRunner = ReturnType<typeof createBillingRunner>;
