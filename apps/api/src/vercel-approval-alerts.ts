import { cronRoutes } from "./delivery/cron.js";
import { vercelCronEntry } from "./cron-startup.js";
import { parseApprovalAlertsEnv } from "./approval-alerts/config.js";
import { startApprovalAlerts } from "./approval-alerts/start.js";

export default vercelCronEntry({
  job: "approval-alerts", cronPath: "/cron/approval-alerts", databaseUrlVariable: "APPROVAL_ALERTS_SERVICE_DATABASE_URL",
  parseEnv: parseApprovalAlertsEnv, start: startApprovalAlerts,
  poolOf: (s) => s.servicePool, errorLabel: "Approval alerts run failed",
  routes: (input) => cronRoutes({ path: "/cron/approval-alerts", killSwitch: "APPROVAL_ALERTS_WORKER", name: "Approval alerts", ...input }),
});
