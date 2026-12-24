import { describe, expect, it } from "vitest";
import { runFailure } from "../src/cron-outcome.js";

describe("runFailure", () => {
  it.each<[string, object, object, object]>([
    ["delivery", { claimed: 2, sent: 0, retried: 0, blocked: 0, dead: 0, errors: 2 },
      { claimed: 2, sent: 1, retried: 0, blocked: 0, dead: 0, errors: 1 },
      { claimed: 0, sent: 0, retried: 0, blocked: 0, dead: 0, errors: 0 }],
    ["activepieces", { claimed: 2, delivered: 0, retried: 0, dead: 0, errors: 2 },
      { claimed: 2, delivered: 0, retried: 1, dead: 0, errors: 1 },
      { claimed: 0, delivered: 0, retried: 0, dead: 0, errors: 0 }],
    ["billing", { passes: 1, claimed: 3, outcomes: { error: 3 }, shopify: null },
      { passes: 1, claimed: 3, outcomes: { error: 1, applied: 2 }, shopify: null },
      { passes: 1, claimed: 0, outcomes: {}, shopify: null }],
    ["followup", { due: 2, finished: 0, drafted: 0, skipped: 0, stopped: 0, errors: 2 },
      { due: 2, finished: 1, drafted: 1, skipped: 0, stopped: 0, errors: 1 },
      { due: 0, finished: 0, drafted: 0, skipped: 0, stopped: 0, errors: 0 }],
    ["followup", { due: 0, resumed: 0, errors: 1 }, { due: 1, resumed: 1, errors: 1 }, { due: 0, resumed: 0, errors: 0 }],
    ["calendar", { passes: 1, counts: { stepsFailed: 2, synced: 0, pushed: 0, notifications: 0 } },
      { passes: 1, counts: { stepsFailed: 1, synced: 3 } }, { passes: 1, counts: { stepsFailed: 0, synced: 0 } }],
    ["connections", { disconnected: 0, swept: 0, checked: 2, failed: 2, succeeded: 0 },
      { disconnected: 1, swept: 0, checked: 2, failed: 1, succeeded: 2 },
      { disconnected: 0, swept: 0, checked: 0, failed: 0, succeeded: 0 }],
    ["approval-alerts", { tenants: 3, sent: 0, gone: 0, refused: 1, unknown: 1, errors: 1 },
      { tenants: 3, sent: 1, gone: 0, refused: 1, unknown: 0, errors: 1 },
      { tenants: 0, sent: 0, gone: 0, refused: 0, unknown: 0, errors: 0 }],
  ])("%s: only-failures alerts; success or idle does not", (job, allFailed, someOk, noWork) => {
    expect([runFailure(job, allFailed), runFailure(job, someOk), runFailure(job, noWork)])
      .toEqual([expect.stringMatching(/failed/), null, null]);
  });
  it("checks billing Shopify/skipped, followup templated, calendar fields, outreach steps, malformed", () => {
    const shopErr = { checked: 1, outcomes: { error: 1 }, stopped: false };
    const shopOk = { checked: 1, outcomes: { plan_synced: 1 }, stopped: false };
    const fBase = { errors: 1, drafted: 0, skipped: 0, stopped: 0 };
    expect([
      runFailure("billing", { outcomes: {}, shopify: shopErr }), runFailure("billing", { outcomes: { error: 1 }, shopify: shopOk }),
      runFailure("billing", { outcomes: { error: 1, skipped: 4 } }),
      runFailure("followup", { ...fBase, templated: { reminder: { errors: 2, queued: 0, skipped: 0, stopped: 0 } } }),
      runFailure("followup", { ...fBase, templated: { reminder: { errors: 0, queued: 3, skipped: 0, stopped: 0 } } }),
      runFailure("calendar", { counts: { syncFailed: 1 } }), runFailure("calendar", { counts: { pushesFailed: 1 } }),
      runFailure("calendar", { counts: { channelFailures: 1 } }), runFailure("calendar", { counts: { pushesFailed: 1, pushed: 1 } }),
      runFailure("outreach", { counts: { mailboxes: 3, stepsFailed: 1, stepsSucceeded: 0 } }),
      runFailure("outreach", { counts: { mailboxes: 3, stepsFailed: 1, stepsSucceeded: 10 } }),
      runFailure("outreach", { counts: { mailboxes: 0, stepsFailed: 0, stepsSucceeded: 0 } }),
      runFailure("other", { errors: 9 }), runFailure("delivery", {}), runFailure("billing", { outcomes: "x", shopify: 3 }),
    ].map(Boolean)).toEqual([true, false, true, true, false, true, true, true, false, true, false, false, false, false, false]);
  });
});
