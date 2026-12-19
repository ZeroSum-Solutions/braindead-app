// GET /cron/activepieces: reuses delivery cronRoutes (activepieces.md W-14).
import { cronRoutes } from "../delivery/cron.js";
import type { CronAlerts } from "../cron-alerts.js";
import type { ActivepiecesRunner } from "./runner.js";

export const activepiecesCronRoutes = (config: {
  readonly cronSecret: string | null;
  readonly runner: ActivepiecesRunner | null;
  readonly onError?: (error: unknown) => void;
  readonly alerts?: CronAlerts;
}) => cronRoutes({ ...config, path: "/cron/activepieces", killSwitch: "ACTIVEPIECES_WEBHOOK_WORKER", name: "Activepieces webhook" });
