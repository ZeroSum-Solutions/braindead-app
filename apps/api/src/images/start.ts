// Builds the image worker with runtime (RLS) and service pools, R2 store, and vendor port.
import { setTimeout as sleep } from "node:timers/promises";
import { createImageWorker, createImageWorkflowPort, type ImageWorker, type ImageWorkflowPort } from "@zs/core";
import type { SiteObjectStore } from "@zs/contracts";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { createR2SiteStore } from "../sites/r2-s3.js";
import type { ImageRunnerEnv } from "./config.js";

export const startImageWorker = (
  env: ImageRunnerEnv,
  deps: {
    readonly clock: { now(): Date }; readonly generateId: () => string;
    readonly port?: ImageWorkflowPort; readonly store?: SiteObjectStore;
  },
): Promise<{ worker: ImageWorker; close(): Promise<void> }> =>
  withDualPools(env, { runtimeApp: "zs-images", serviceApp: "zs-images-service", label: "Image", serviceMax: 2 }, ({ servicePool, db }) => {
    const port = deps.port ?? createImageWorkflowPort(env.images.config, {
      fetch: (url, init) => fetch(url, init), clock: deps.clock, sleep: (ms) => sleep(ms),
      ...(env.images.apiKey === undefined ? {} : { apiKey: env.images.apiKey }),
      ...(env.images.vendorCostMicros === undefined ? {} : { vendorCostMicros: env.images.vendorCostMicros }),
    });
    return {
      worker: createImageWorker({
        service: serviceOf(servicePool), db,
        store: deps.store ?? createR2SiteStore(env.r2, { fetch: globalThis.fetch, clock: deps.clock }),
        port, config: env.images.config, clock: deps.clock, generateId: deps.generateId,
        report: (event) => { if (event.kind === "failed" || event.kind === "error") console.warn("Image worker", event); },
      }),
    };
  });
