import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";
import { parseIntakeSweepEnv } from "./intake-sweep/config.js";
import { startIntakeSweep } from "./intake-sweep/start.js";

export default vercelCronEntry({
  job: "intake-sweep", cronPath: "/cron/intake-sweep", databaseUrlVariable: "INTAKE_SWEEP_SERVICE_DATABASE_URL",
  parseEnv: parseIntakeSweepEnv, start: startIntakeSweep,
  poolOf: (s) => s.servicePool, errorLabel: "Intake sweep run failed",
  routes: (input) => cronRoutes({ path: "/cron/intake-sweep", killSwitch: "INTAKE_SWEEP_WORKER", name: "Intake sweep", ...input }),
});
