// Entry point: `pnpm billing:worker` (stripe.md S-8, plans.md PL-18).
import process from "node:process";
import { parseBillingEnv } from "../billing/config.js";
import { startBillingRunner } from "../billing/start.js";
import { runPoolRunner } from "./worker-cli.js";

await runPoolRunner(
  "BILLING_WORKER", "Billing", parseBillingEnv(process.env).runner, startBillingRunner,
  (s) => s.claimed > 0 || Boolean(s.shopify && (s.shopify.checked > 0 || s.shopify.stopped)),
);
