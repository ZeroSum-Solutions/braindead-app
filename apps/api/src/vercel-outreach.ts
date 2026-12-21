import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";
import { assertOutreachCronFits, parseOutreachEnv } from "./outreach/config.js";
import { startOutreachRunner } from "./outreach/start.js";

export default vercelCronEntry({
  job: "outreach", cronPath: "/cron/outreach", databaseUrlVariable: "OUTREACH_DATABASE_URL",
  parseEnv: parseOutreachEnv, assertFits: assertOutreachCronFits, start: startOutreachRunner,
  poolOf: (s) => s.servicePool, errorLabel: "Outreach run failed",
  routes: (input) => cronRoutes({ path: "/cron/outreach", killSwitch: "OUTREACH_WORKER", name: "Outreach", ...input }),
});
