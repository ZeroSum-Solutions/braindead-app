// Builds the calendar runner, service pool, and Google client.
import { createGoogleClient } from "@zs/core";
import type { Pool } from "pg";
import { withSinglePool } from "../delivery/worker-kit.js";
import type { CalendarRunnerEnv } from "./config.js";
import { createCalendarRunner, createCalendarWorkerFromPool, type CalendarRunner } from "./runner.js";

const NOTEWORTHY = new Set(["reauthorize", "disconnect_retry", "channel_failed", "push_failed", "step_failed", "sync_failed"]);

export const startCalendarRunner = (
  env: CalendarRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string },
): { runner: CalendarRunner; pool: Pool } =>
  withSinglePool(env, "zs-calendar", "Calendar", (pool) => ({
    runner: createCalendarRunner({
      worker: createCalendarWorkerFromPool({
        pool, google: createGoogleClient({ config: env.client }), ...deps,
        config: {
          privateKey: env.privateKey, channelSecret: env.channelSecret,
          ...(env.webhookUrl === undefined ? {} : { webhookUrl: env.webhookUrl }),
          ...(env.eventTitle === undefined ? {} : { eventTitle: env.eventTitle }),
        },
        report: (event) => { if (NOTEWORTHY.has(event.kind)) console.warn("Calendar worker", event); },
      }),
      clock: deps.clock, budgetMs: env.budgetMs,
    }),
  }));
