// Activepieces webhook worker env (activepieces.md W-14). Never reads process.env.
import { z } from "zod";
import { activepiecesKeySecretSchema, activepiecesLoopbackSchema, assertLoopbackOnly } from "../config.js";
import {
  assertCronBudgetFits, assertPinnedTls, caCertSchema, optPair, parseCronSwitch, workerBudget, type CronEnv,
} from "../delivery/worker-kit.js";
import { int } from "../env-schema.js";

const { budget, interval } = workerBudget();
const onSchema = z.object({
  ACTIVEPIECES_DATABASE_URL: z.string().min(1), DATABASE_CA_CERT: caCertSchema,
  ACTIVEPIECES_KEY_SECRET: activepiecesKeySecretSchema,
  ACTIVEPIECES_KEY_PREVIOUS_SECRET: activepiecesKeySecretSchema.optional(),
  ACTIVEPIECES_ALLOW_LOOPBACK: activepiecesLoopbackSchema,
  ACTIVEPIECES_WORKER_ID: z.string().min(1).max(200).default("activepieces"),
  ACTIVEPIECES_RUN_BUDGET_MS: budget, ACTIVEPIECES_INTERVAL_MS: interval,
  ACTIVEPIECES_CLAIM_LIMIT: int(1, 50).default(2),
  ACTIVEPIECES_REQUEST_TIMEOUT_MS: int(1_000, 30_000).default(5_000),
  ACTIVEPIECES_MAX_ATTEMPTS: int(1, 50).default(8),
});

export interface ActivepiecesRunnerEnv {
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly keySecrets: { readonly current: string; readonly previous?: string };
  readonly allowLoopback: boolean; readonly workerId: string; readonly budgetMs: number;
  readonly claimLimit: number; readonly requestTimeoutMs: number; readonly maxAttempts: number; readonly intervalMs: number;
}
export type ActivepiecesWorkerEnv = CronEnv<ActivepiecesRunnerEnv>;
export const assertActivepiecesCronFits = (r: ActivepiecesRunnerEnv | null) =>
  assertCronBudgetFits("ACTIVEPIECES_RUN_BUDGET_MS", r);

export const parseActivepiecesWorkerEnv = (env: Readonly<Record<string, string | undefined>>): ActivepiecesWorkerEnv =>
  parseCronSwitch(env, "ACTIVEPIECES_WEBHOOK_WORKER", onSchema, (d) => {
    assertPinnedTls("ACTIVEPIECES_DATABASE_URL", d.ACTIVEPIECES_DATABASE_URL, d.DATABASE_CA_CERT);
    const allowLoopback = d.ACTIVEPIECES_ALLOW_LOOPBACK === "on";
    if (allowLoopback) assertLoopbackOnly("ACTIVEPIECES_ALLOW_LOOPBACK", d.ACTIVEPIECES_DATABASE_URL);
    if (d.ACTIVEPIECES_CLAIM_LIMIT * d.ACTIVEPIECES_REQUEST_TIMEOUT_MS > d.ACTIVEPIECES_RUN_BUDGET_MS)
      throw new Error(
        "Invalid environment: ACTIVEPIECES_CLAIM_LIMIT × ACTIVEPIECES_REQUEST_TIMEOUT_MS must fit in ACTIVEPIECES_RUN_BUDGET_MS",
      );
    return {
      serviceDatabaseUrl: d.ACTIVEPIECES_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
      keySecrets: optPair(d.ACTIVEPIECES_KEY_SECRET, d.ACTIVEPIECES_KEY_PREVIOUS_SECRET),
      allowLoopback, workerId: d.ACTIVEPIECES_WORKER_ID, budgetMs: d.ACTIVEPIECES_RUN_BUDGET_MS,
      claimLimit: d.ACTIVEPIECES_CLAIM_LIMIT, requestTimeoutMs: d.ACTIVEPIECES_REQUEST_TIMEOUT_MS,
      maxAttempts: d.ACTIVEPIECES_MAX_ATTEMPTS, intervalMs: d.ACTIVEPIECES_INTERVAL_MS,
    };
  });
