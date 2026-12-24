// Builds the alert worker (approvals.md A-19): the runtime pool claims under RLS, the service pool only finds the tenants.
import { createAlertWorker, createPushSender, type AlertRunSummary } from "@zs/core";
import { describeCronError } from "../cron-alerts.js";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { PUSH_TIMEOUT_MS, type ApprovalAlertsEnv } from "./config.js";

export const startApprovalAlerts = (
  env: ApprovalAlertsEnv,
  deps: { readonly clock: { now(): Date }; readonly fetch?: (url: string, init: RequestInit) => Promise<Response> },
) => withDualPools(env, { runtimeApp: "zs-approval-alerts", serviceApp: "zs-approval-alerts-service", label: "Approval alerts", runtimeMax: 1 },
  ({ servicePool, db }): { runner: { run(): Promise<AlertRunSummary> } } => ({
    runner: createAlertWorker({
      service: serviceOf(servicePool), db, clock: deps.clock, timeoutMs: PUSH_TIMEOUT_MS, budgetMs: env.budgetMs,
      send: createPushSender({ keys: env.keys, clock: deps.clock, timeoutMs: PUSH_TIMEOUT_MS, fetch: deps.fetch ?? ((url, init) => fetch(url, init)) }),
      report: (e) => console.error("Approval alert not sent", "error" in e ? { tenantId: e.tenantId, error: describeCronError(e.error) } : e),
    }),
  }));
