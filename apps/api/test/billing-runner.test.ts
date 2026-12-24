// M5 billing runner (stripe.md S-8, plans.md PL-18): GET /cron/billing and run loop.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingWorker } from "@zs/core";
import { createBillingRunner, type BillingRunSummary } from "../src/billing/runner.js";
import { cronSuite } from "./api-test-kit.js";
const sum = (over: Partial<BillingRunSummary> = {}): BillingRunSummary => ({
  passes: 1, claimed: 0, outcomes: {}, budgetSpent: false, ...over,});

describe("GET /cron/billing & createBillingRunner", () => {
  cronSuite({
    path: "/cron/billing", killSwitch: "BILLING_WORKER", name: "Billing",
    summary: sum({ passes: 2, claimed: 3, outcomes: { credited: 2, ignored: 1 } }),
    wrongPaths: ["/cron/delivery", "/cron/other", "/"], checkDefaults: true,});
  const START = Date.parse("2026-10-20T09:00:00.000Z");
  let now = START;
  const clock = { now: () => new Date(now) };
  beforeEach(() => { now = START; });
  const stub = (passes: Array<{ claimed: number; outcomes?: Record<string, number>; takesMs?: number }>) => {
    const limits: number[] = []; const deadlines: Array<number | undefined> = [];
    const worker = {
      config: {}, async runOnce(limit = 50, opts: { deadline?: Date } = {}) {
        limits.push(limit); deadlines.push(opts.deadline?.getTime());
        const pass = passes[limits.length - 1]!;
        now += pass.takesMs ?? 0;
        return { claimed: pass.claimed, outcomes: pass.outcomes ?? {} };
      },};
    return { worker: worker as unknown as BillingWorker, limits, deadlines };
  };

  it("handles short/idle/full/budget/Shopify/error cases", async () => {
    for (const [passes, claimLimit, budgetMs, expected, expLimits] of [
      [[{ claimed: 2, outcomes: { credited: 2 } }], 3, 20_000, sum({ claimed: 2, outcomes: { credited: 2 } }), [3]],
      [[{ claimed: 0 }], 50, 20_000, sum(), [50]],
      [[{ claimed: 2, outcomes: { credited: 1, ignored: 1 } }, { claimed: 2, outcomes: { refund_debited: 1, credited: 1 } },
        { claimed: 1, outcomes: { orphaned: 1 } }], 2, 20_000,
        { passes: 3, claimed: 5, outcomes: { credited: 2, ignored: 1, refund_debited: 1, orphaned: 1 }, budgetSpent: false }, [2, 2, 2]],
      [[{ claimed: 2, outcomes: { credited: 2 }, takesMs: 3_000 }, { claimed: 2, outcomes: { credited: 2 }, takesMs: 2_000 },
        { claimed: 2, outcomes: { credited: 2 } }], 2, 5_000,
        { passes: 2, claimed: 4, outcomes: { credited: 4 }, budgetSpent: true }, [2, 2]],
      [[{ claimed: 1, outcomes: { credited: 1 }, takesMs: 9_000 }], 1, 1_000,
        { passes: 1, claimed: 1, outcomes: { credited: 1 }, budgetSpent: true }, [1]],
      [[{ claimed: 2, takesMs: 4_000 }, { claimed: 1, takesMs: 4_000 }], 2, 5_000,
        { passes: 2, claimed: 3, outcomes: {}, budgetSpent: false }, [2, 2]],] as const) {
      now = START;
      const s = stub([...passes]);
      expect(await createBillingRunner({ worker: s.worker, clock, budgetMs, claimLimit }).run()).toEqual(expected);
      expect(s.limits).toEqual(expLimits);
    }
    now = START;
    const s1 = stub([{ claimed: 2, takesMs: 1_000 }, { claimed: 0 }]);
    await createBillingRunner({ worker: s1.worker, clock, budgetMs: 5_000, claimLimit: 2 }).run();
    expect(s1.deadlines).toEqual([START + 5_000, START + 5_000]);
    now = START;
    const deadlines: Array<number | undefined> = [];
    const shopify = { async runOnce(o: { deadline?: Date }) {
      deadlines.push(o.deadline?.getTime()); return { checked: 2, outcomes: { plan_synced: 2 }, stopped: false };
    } };
    const s2 = stub([{ claimed: 1, outcomes: { credited: 1 }, takesMs: 1_000 }]);
    expect(await createBillingRunner({ worker: s2.worker, clock, budgetMs: 5_000, claimLimit: 2, shopify }).run()).toEqual({
      ...sum({ claimed: 1, outcomes: { credited: 1 } }), shopify: { checked: 2, outcomes: { plan_synced: 2 }, stopped: false },});
    expect(deadlines).toEqual([START + 5_000]);
    now = START;
    const runOnce = vi.fn();
    expect(await createBillingRunner({
      worker: stub([{ claimed: 2, takesMs: 6_000 }]).worker, clock, budgetMs: 5_000, claimLimit: 2, shopify: { runOnce },
    }).run()).toMatchObject({ budgetSpent: true, shopify: null });
    expect(runOnce).not.toHaveBeenCalled();
    // PL-29: the sweep of old addresses runs on every pass, a spent budget included, and a failed one fails the run.
    now = START;
    const swept = createBillingRunner({ worker: stub([{ claimed: 2, takesMs: 6_000 }]).worker, clock, budgetMs: 5_000, claimLimit: 2,
      shopify: { runOnce }, eraseTesterEmails: async () => 3 });
    expect(await swept.run()).toMatchObject({ budgetSpent: true, testerEmailsErased: 3, shopify: null });
    now = START;
    const paid = vi.fn(async () => ({ checked: 0, outcomes: {}, stopped: false }));
    await expect(createBillingRunner({ worker: stub([{ claimed: 0 }]).worker, clock, budgetMs: 5_000, claimLimit: 2, shopify: { runOnce: paid },
      eraseTesterEmails: async () => { throw new Error("sweep failed"); } }).run()).rejects.toThrow("sweep failed");
    expect(paid).toHaveBeenCalledOnce();
    const boom = { config: {}, runOnce: async () => { throw new Error("pool closed"); } } as unknown as BillingWorker;
    await expect(createBillingRunner({ worker: boom, clock, budgetMs: 20_000, claimLimit: 2 }).run()).rejects.toThrow("pool closed");
  });
});
