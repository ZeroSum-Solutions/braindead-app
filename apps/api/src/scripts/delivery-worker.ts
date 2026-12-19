// Entry point: `pnpm delivery:worker` (resend.md R-9).
import process from "node:process";
import { parseDeliveryEnv } from "../delivery/config.js";
import { startDeliveryRunner } from "../delivery/start.js";
import { runPoolRunner } from "./worker-cli.js";

await runPoolRunner(
  "DELIVERY_WORKER", "Delivery", parseDeliveryEnv(process.env).runner, startDeliveryRunner,
  (s) => s.claimed > 0 || s.ingested > 0,
);
