import { assertBillingCronFits, parseBillingEnv } from "./billing/config.js";
import { startBillingRunner } from "./billing/start.js";
import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";

export default vercelCronEntry({
  job: "billing", cronPath: "/cron/billing", databaseUrlVariable: "BILLING_DATABASE_URL",
  parseEnv: parseBillingEnv, assertFits: assertBillingCronFits, start: startBillingRunner,
  poolOf: (s) => s.pool, errorLabel: "Billing run failed",
  routes: (input) => cronRoutes({ path: "/cron/billing", killSwitch: "BILLING_WORKER", name: "Billing", ...input }),
});
