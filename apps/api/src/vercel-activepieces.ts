import { assertActivepiecesCronFits, parseActivepiecesWorkerEnv } from "./activepieces/config.js";
import { activepiecesCronRoutes } from "./activepieces/cron.js";
import { startActivepiecesRunner } from "./activepieces/start.js";
import { vercelCronEntry } from "./cron-startup.js";

export default vercelCronEntry({
  job: "activepieces", cronPath: "/cron/activepieces", databaseUrlVariable: "ACTIVEPIECES_DATABASE_URL",
  parseEnv: parseActivepiecesWorkerEnv, assertFits: assertActivepiecesCronFits, start: startActivepiecesRunner,
  poolOf: (s) => s.pool, routes: activepiecesCronRoutes, errorLabel: "Activepieces webhook run failed",
});
