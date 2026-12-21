import process from "node:process";
import { serve } from "@hono/node-server";
import { parseEnrichmentEnv } from "@zs/core";
import { parseServerEnv } from "./config.js";
import { createServer } from "./server.js";

const env = parseServerEnv(process.env);
const { app, pool } = await createServer(env, { now: () => new Date() }, { enrichment: parseEnrichmentEnv(process.env) });
const server = serve({ fetch: app.fetch, port: env.port }, (info) => {
  console.log(`zs-business API listening on http://localhost:${info.port}`);
  if (env.publicIntake === null) console.log("Public booking routes are off: PUBLIC_BOOKING_KEY_SECRET is not set");
  if ((env.publicIntake || env.unsubscribe || env.signInLimiterSecrets) && env.rateLimitStore === "memory")
    console.log("Public route limits count in this process only (PUBLIC_RATE_LIMIT_STORE=memory)");
});
const shutdown = () => { server.close(); void pool.end(); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
