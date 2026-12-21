// Builds the intake sweep runner with runtime (RLS) and service (cron alerts) pools.
import type { SiteObjectStore } from "@zs/contracts";
import { createDocumentIntakeSession } from "@zs/core";
import type { Pool } from "pg";
import { withDualPools } from "../delivery/worker-kit.js";
import { createR2SiteStore } from "../sites/r2-s3.js";
import type { IntakeSweepRunnerEnv } from "./config.js";
import { createIntakeSweepRunner, type IntakeSweepRunner } from "./runner.js";
import { createIntakeFileStore } from "./store.js";

export const startIntakeSweep = (
  env: IntakeSweepRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string; readonly objects?: SiteObjectStore },
): Promise<{ runner: IntakeSweepRunner; servicePool: Pool; close(): Promise<void> }> =>
  withDualPools(
    env, { runtimeApp: "zs-intake-sweep", serviceApp: "zs-intake-sweep-service", label: "Intake sweep", runtimeMax: 1 },
    ({ db }) => {
      const objects = deps.objects ?? createR2SiteStore(env.r2, { fetch: globalThis.fetch, clock: deps.clock });
      const session = createDocumentIntakeSession(
        { db, clock: deps.clock, generateId: deps.generateId }, { store: createIntakeFileStore(objects) },
      );
      return {
        runner: createIntakeSweepRunner({
          sweep: session, batch: env.batch, budgetMs: env.runBudgetMs, now: () => deps.clock.now().getTime(),
        }),
      };
    },
  );
