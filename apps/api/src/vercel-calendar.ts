import { assertCalendarCronFits, parseCalendarEnv } from "./calendar/config.js";
import { startCalendarRunner } from "./calendar/start.js";
import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";

export default vercelCronEntry({
  job: "calendar", cronPath: "/cron/calendar", databaseUrlVariable: "CALENDAR_DATABASE_URL",
  parseEnv: parseCalendarEnv, assertFits: assertCalendarCronFits, start: startCalendarRunner,
  poolOf: (s) => s.pool, errorLabel: "Calendar run failed",
  routes: (input) => cronRoutes({ path: "/cron/calendar", killSwitch: "CALENDAR_WORKER", name: "Calendar", ...input }),
});
