// Entry point: `pnpm activepieces:worker` (activepieces.md W-14).
import process from "node:process";
import { parseActivepiecesWorkerEnv } from "../activepieces/config.js";
import { startActivepiecesRunner } from "../activepieces/start.js";
import { runPoolRunner } from "./worker-cli.js";

await runPoolRunner(
  "ACTIVEPIECES_WEBHOOK_WORKER", "Activepieces webhook",
  parseActivepiecesWorkerEnv(process.env).runner, startActivepiecesRunner,
  (s) => s.claimed > 0 || s.ingested > 0,
);
