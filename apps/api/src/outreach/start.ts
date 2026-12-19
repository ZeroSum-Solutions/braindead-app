// Builds the outreach runner with service and runtime (RLS) pools, Gmail client, and OAuth client.
import { createGmailClient, createGoogleClient } from "@zs/core";
import type { Pool } from "pg";
import { withDualPools } from "../delivery/worker-kit.js";
import type { OutreachRunnerEnv } from "./config.js";
import { createOutreachRunner, type OutreachRunner } from "./runner.js";

const NOTEWORTHY = new Set([
  "outreach_mailbox_reauthorize", "outreach_history_reset", "outreach_gmail_daily_limit", "outreach_send_outcome_unknown",
  "outreach_bounce_rate", "outreach_campaign_paused", "outreach_lost_lease", "outreach_step_failed",
]);

export const startOutreachRunner = (
  env: OutreachRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string },
): Promise<{ runner: OutreachRunner; servicePool: Pool; close(): Promise<void> }> =>
  withDualPools(
    env,
    { runtimeApp: "zs-outreach-runtime", serviceApp: "zs-outreach", label: "Outreach", runtimeMax: 1, serviceMax: 2 },
    ({ servicePool, db }) => ({
      runner: createOutreachRunner({
        servicePool, db,
        gmail: createGmailClient({ config: env.gmailBaseUrl === undefined ? {} : { baseUrl: env.gmailBaseUrl } }),
        oauth: createGoogleClient({ config: env.client }),
        ...deps,
        config: {
          privateKey: env.privateKey, tenants: [...env.tenants], sendEnabled: env.sendEnabled,
          mailboxDailyLimit: env.mailboxDailyLimit, sendsPerTick: env.sendsPerTick, minGapMs: env.minGapMs,
          probeDelayMs: env.probeDelayMs, runBudgetMs: env.budgetMs,
          unsubscribeBaseUrl: env.unsubscribe.baseUrl, unsubscribeSecret: env.unsubscribe.secret,
        },
        report: (event) => { if (NOTEWORTHY.has(event.kind)) console.warn("Outreach worker", event); },
      }),
    }),
  );
