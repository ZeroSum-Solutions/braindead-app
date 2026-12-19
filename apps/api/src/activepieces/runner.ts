// Activepieces webhook worker process (activepieces.md W-14).
import {
  createNodeWebhookTransport, createWebhookWorker,
  type WebhookReport, type WebhookStepResult, type WebhookTransport, type WebhookWorker,
} from "@zs/core";
import type { Pool } from "pg";
import { runClaimPasses, serviceOf } from "../delivery/worker-kit.js";
import type { ActivepiecesRunnerEnv } from "./config.js";

export interface ActivepiecesRunnerDeps {
  readonly env: ActivepiecesRunnerEnv; readonly pool: Pool; readonly clock: { now(): Date };
  readonly generateId: () => string; readonly transport?: WebhookTransport;
  readonly report?: (event: WebhookReport) => void;
}
export interface ActivepiecesRunSummary {
  readonly passes: number; readonly ingested: number; readonly claimed: number;
  readonly delivered: number; readonly retried: number; readonly dead: number;
  readonly errors: number; readonly budgetSpent: boolean;
}

export const createWebhookWorkerFromEnv = (deps: ActivepiecesRunnerDeps): WebhookWorker =>
  createWebhookWorker({
    service: serviceOf(deps.pool),
    transport: deps.transport ?? createNodeWebhookTransport({ allowLoopback: deps.env.allowLoopback }),
    keys: deps.env.keySecrets, clock: deps.clock, generateId: deps.generateId,
    ...(deps.report ? { report: deps.report } : {}),
    config: {
      workerId: deps.env.workerId, requestTimeoutMs: deps.env.requestTimeoutMs,
      leaseMs: Math.max(60_000, deps.env.requestTimeoutMs * 4),
      maxAttempts: deps.env.maxAttempts, allowLoopback: deps.env.allowLoopback,
    },
  });

type Key = "delivered" | "retried" | "dead" | "errors";
const MAP: Partial<Record<WebhookStepResult["outcome"], Key>> = { delivered: "delivered", retry: "retried", dead: "dead", error: "errors" };

export const createActivepiecesRunner = (input: {
  readonly worker: WebhookWorker; readonly clock: { now(): Date }; readonly budgetMs: number; readonly claimLimit: number;
}) => ({
  run: (): Promise<ActivepiecesRunSummary> => runClaimPasses({
    runOnce: (opts) => input.worker.runOnce(opts), clock: input.clock,
    budgetMs: input.budgetMs, claimLimit: input.claimLimit,
    estimateMs: input.claimLimit * input.worker.config.requestTimeoutMs,
    counts: { delivered: 0, retried: 0, dead: 0, errors: 0 }, map: MAP,
  }),
});
export type ActivepiecesRunner = ReturnType<typeof createActivepiecesRunner>;
