import { assertDeliveryCronFits, parseDeliveryEnv } from "./delivery/config.js";
import { cronRoutes } from "./delivery/cron.js";
import { startDeliveryRunner } from "./delivery/start.js";
import { vercelCronEntry } from "./cron-startup.js";

export default vercelCronEntry({
  job: "delivery", cronPath: "/cron/delivery", databaseUrlVariable: "DELIVERY_DATABASE_URL",
  parseEnv: parseDeliveryEnv, assertFits: assertDeliveryCronFits, start: startDeliveryRunner,
  poolOf: (s) => s.pool, routes: cronRoutes, errorLabel: "Delivery run failed",
});
