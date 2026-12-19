// M3d delivery worker process (resend.md R-9).
import {
  approvalForAction, approvalsFromRecords, createDeliveryWorker, createResendProvider, createTwilioProvider,
  settleReplyDelivery, smsSenderNumber, smsStatusEvidence,
  type DeliveryProvider, type DeliveryReport, type DeliveryWorker, type StepResult,
} from "@zs/core";
import type { Pool } from "pg";
import { deliveryPassEstimateMs, type DeliveryRunnerEnv } from "./config.js";
import { runClaimPasses, serviceOf } from "./worker-kit.js";

export const smsNotConfigured: DeliveryProvider = {
  name: "sms-not-configured", dedupeWindowMs: 86_400_000,
  send: async () => ({ status: "rejected", code: "sms_provider_not_configured" }),
};
export interface DeliveryRunnerDeps {
  readonly env: DeliveryRunnerEnv; readonly pool: Pool; readonly clock: { now(): Date };
  readonly generateId: () => string; readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly report?: (event: DeliveryReport) => void;
}
export interface RunSummary {
  readonly passes: number; readonly ingested: number; readonly claimed: number;
  readonly sent: number; readonly retried: number; readonly blocked: number;
  readonly dead: number; readonly errors: number; readonly budgetSpent: boolean;
}

export function createDeliveryWorkerFromEnv(deps: DeliveryRunnerDeps): DeliveryWorker {
  const service = serviceOf(deps.pool), fetchOpt = deps.fetch ? { fetch: deps.fetch } : {};
  return createDeliveryWorker({
    service,
    providers: {
      email: createResendProvider({ config: deps.env.resend, ...fetchOpt }),
      sms: deps.env.twilio === null ? smsNotConfigured : createTwilioProvider({
        config: deps.env.twilio, ...fetchOpt,
        senderFor: (t) => service((tx) => smsSenderNumber(tx, t)),
        findStatus: (i) => service((tx) => smsStatusEvidence(tx, i)),
      }),
    },
    approvals: approvalsFromRecords(approvalForAction, deps.clock),
    onSettled: async (tx, t, m, o, at) => { await settleReplyDelivery(tx, t, m, o, at); },
    clock: deps.clock, generateId: deps.generateId, ...(deps.report ? { report: deps.report } : {}),
    config: {
      workerId: deps.env.workerId, providerTimeoutMs: deps.env.providerTimeoutMs,
      leaseMs: Math.max(60_000, deps.env.providerTimeoutMs * 4),
      pricing: deps.env.pricing, unsubscribe: deps.env.unsubscribe,
    },
  });
}

type Key = "sent" | "retried" | "blocked" | "dead" | "errors";
const MAP: Partial<Record<StepResult["outcome"], Key>> = {
  sent: "sent", retry: "retried", blocked: "blocked", dead: "dead", error: "errors",
};

export const createDeliveryRunner = (input: {
  readonly worker: DeliveryWorker; readonly clock: { now(): Date }; readonly budgetMs: number; readonly claimLimit: number;
}) => ({
  run: (): Promise<RunSummary> => runClaimPasses({
    runOnce: (opts) => input.worker.runOnce(opts), clock: input.clock,
    budgetMs: input.budgetMs, claimLimit: input.claimLimit,
    estimateMs: deliveryPassEstimateMs(input.claimLimit, input.worker.config.providerTimeoutMs),
    useLastPass: true, counts: { sent: 0, retried: 0, blocked: 0, dead: 0, errors: 0 }, map: MAP,
  }),
});
export type DeliveryRunner = ReturnType<typeof createDeliveryRunner>;
