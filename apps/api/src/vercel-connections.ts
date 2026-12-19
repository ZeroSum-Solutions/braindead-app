import process from "node:process";
import { Hono } from "hono";
import { apiErrorBody } from "@zs/core";
import { parseConnectionsEnv } from "./connections/config.js";
import { connectionsInternalRoutes } from "./connections/internal.js";
import { createConnectionsRunner } from "./connections/runner.js";
import { startConnectionsWorker } from "./connections/start.js";
import { shopifyWebhookRoutes } from "./connections/shopify-webhook.js";
import { createCronAlertsOnPool } from "./cron-alerts.js";
import { serveCronEntry } from "./cron-startup.js";
import { cronRoutes } from "./delivery/cron.js";
import { responseHeaders } from "./response-headers.js";

export default serveCronEntry({
  job: "connections", cronPath: "/cron/connections", databaseUrlVariable: "CONNECTIONS_DATABASE_URL", otherPaths: "build",
  build: (clock) => {
    const env = parseConnectionsEnv(process.env);
    const started = env.worker === null ? null : startConnectionsWorker(env.worker, { clock });
    const worker = started?.worker ?? null, native = started?.native ?? null, app = new Hono();
    app.use("*", responseHeaders)
      .route("/", cronRoutes({
        path: "/cron/connections", killSwitch: "the CONNECTIONS_ variables", name: "Connections", cronSecret: env.cronSecret,
        runner: worker === null ? null : createConnectionsRunner(worker),
        ...(started === null ? {} : { alerts: createCronAlertsOnPool(started.pool, clock, process.env) }),
        onError: (e) => console.error("Connections run failed", e),
      }))
      .route("/", connectionsInternalRoutes({
        worker, native, env: env.worker?.env ?? "preview", secrets: env.worker?.internalSecrets ?? { current: "" }, clock,
        onRefused: (operation, reason) => console.warn("Connections internal request refused", { operation, reason }),
        onError: (e) => console.error("Connections internal request failed", e),
      }))
      .route("/", shopifyWebhookRoutes({ native, onError: (e) => console.error("Shopify webhook failed", e) }))
      .notFound((c) => c.json(apiErrorBody("NotFound", "Route not found"), 404));
    return { fetch: app.fetch, disabled: worker === null };
  },
});
