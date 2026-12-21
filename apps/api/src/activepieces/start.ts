// Builds the Activepieces webhook runner and its service pool.
import type { Pool } from "pg";
import { withSinglePool } from "../delivery/worker-kit.js";
import type { ActivepiecesRunnerEnv } from "./config.js";
import { createActivepiecesRunner, createWebhookWorkerFromEnv, type ActivepiecesRunner } from "./runner.js";

export const startActivepiecesRunner = (
  env: ActivepiecesRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string },
): { runner: ActivepiecesRunner; pool: Pool } =>
  withSinglePool(env, `zs-activepieces:${env.workerId}`, "Activepieces", (pool) => ({
    runner: createActivepiecesRunner({
      worker: createWebhookWorkerFromEnv({
        env, pool, ...deps, report: (event) => console.warn("Activepieces webhook worker", event),
      }),
      clock: deps.clock, budgetMs: env.budgetMs, claimLimit: env.claimLimit,
    }),
  }));
