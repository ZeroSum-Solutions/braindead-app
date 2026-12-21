import { parseFollowUpEnv } from "./followup/config.js";
import { followUpCronRoutes } from "./followup/cron.js";
import { startFollowUpRunner } from "./followup/start.js";
import { vercelCronEntry } from "./cron-startup.js";

export default vercelCronEntry({
  job: "followup", cronPath: "/cron/followup", databaseUrlVariable: "FOLLOWUP_SERVICE_DATABASE_URL",
  parseEnv: parseFollowUpEnv, start: startFollowUpRunner,
  poolOf: (s) => s.servicePool, routes: followUpCronRoutes, errorLabel: "Follow-up run failed",
});
