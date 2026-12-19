// Builds the delivery runner, service pool, and heartbeats (PL-26).
import type { Pool } from "pg";
import { createRunnerHeartbeats, DELIVERY_HEARTBEAT_SECONDS, serviceOnPool, withHeartbeats } from "../runner-heartbeat.js";
import type { DeliveryRunnerEnv } from "./config.js";
import { createDeliveryRunner, createDeliveryWorkerFromEnv, type DeliveryRunner } from "./runner.js";
import { withSinglePool } from "./worker-kit.js";

export const startDeliveryRunner = (
  env: DeliveryRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string },
): { runner: DeliveryRunner; pool: Pool } =>
  withSinglePool(env, `zs-delivery:${env.workerId}`, "Delivery", (pool) => {
    const worker = createDeliveryWorkerFromEnv({
      env, pool, ...deps, report: (event) => console.warn("Delivery worker", event),
    });
    const window = Math.max(DELIVERY_HEARTBEAT_SECONDS, Math.ceil(env.intervalMs / 1000) * 4);
    const runner = withHeartbeats(
      createDeliveryRunner({ worker, clock: deps.clock, budgetMs: env.budgetMs, claimLimit: env.claimLimit }),
      {
        job: "delivery",
        heartbeats: createRunnerHeartbeats({ service: serviceOnPool(pool), clock: deps.clock }),
        beats: [
          { runner: "delivery_email", freshForSeconds: window },
          ...(env.twilio !== null ? [{ runner: "delivery_sms" as const, freshForSeconds: window }] : []),
        ],
      },
    );
    return { runner };
  });
