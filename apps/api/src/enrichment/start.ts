// Builds the enrichment worker and its service pool.
import { createEnrichmentWorker, createFakeEnrichment, createTregEnrichment, type EnrichmentPort, type EnrichmentWorker } from "@zs/core";
import type { Pool } from "pg";
import { serviceOf, withSinglePool } from "../delivery/worker-kit.js";
import type { EnrichmentRunnerEnv } from "./config.js";

export const startEnrichmentWorker = (
  env: EnrichmentRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string; readonly port?: EnrichmentPort },
): { worker: EnrichmentWorker; pool: Pool } =>
  withSinglePool(env, `zs-enrichment:${env.workerId}`, "Enrichment", (pool) => ({
    worker: createEnrichmentWorker({
      service: serviceOf(pool),
      port: deps.port ?? (env.enrichment.provider === "treg" && env.tregToken !== undefined
        ? createTregEnrichment({
          token: env.tregToken, clock: deps.clock, timeoutMs: env.providerTimeoutMs,
          ...(env.tregBaseUrl === undefined ? {} : { baseUrl: env.tregBaseUrl }),
        })
        : createFakeEnrichment()),
      clock: deps.clock, generateId: deps.generateId,
      report: (event) => console.warn("Enrichment worker", event), // operator-only (E-16)
      config: {
        workerId: env.workerId, providerTimeoutMs: env.providerTimeoutMs, maxAttempts: env.maxAttempts,
        leaseMs: Math.max(60_000, env.providerTimeoutMs * 4), enrichment: env.enrichment,
      },
    }),
  }));
