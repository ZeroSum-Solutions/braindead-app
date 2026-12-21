import process from "node:process";
import { getRequestListener } from "@hono/node-server";
import { parseEnrichmentEnv } from "@zs/core";
import { parseServerEnv } from "./config.js";
import { createServer } from "./server.js";

const { app } = await createServer(parseServerEnv(process.env), { now: () => new Date() }, { enrichment: parseEnrichmentEnv(process.env) });
export default getRequestListener(app.fetch);
