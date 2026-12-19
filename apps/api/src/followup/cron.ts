// GET /cron/followup: reuses delivery cronRoutes (agents.md G-13).
import { cronRoutes } from "../delivery/cron.js";
import type { CronAlerts } from "../cron-alerts.js";
import type { ScheduledFollowUps } from "./runner.js";

export const followUpCronRoutes = (config: {
  readonly cronSecret: string | null;
  readonly runner: ScheduledFollowUps | null;
  readonly onError?: (error: unknown) => void;
  readonly alerts?: CronAlerts;
}) => cronRoutes({ ...config, path: "/cron/followup", killSwitch: "FOLLOWUP_AGENT", name: "Follow-up" });
