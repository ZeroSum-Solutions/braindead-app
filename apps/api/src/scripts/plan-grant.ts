// Entry point (local): grant or clear a Hub plan (plans.md PL-21..PL-24).
import { resolve } from "node:path";
import process from "node:process";
import { Pool } from "pg";
import { assertLocalDatabaseUrl, describeDatabase } from "../config.js";
import { parsePlanGrantFlags, planGrant, readGrantFacts, runPlanGrant } from "../plan-grant.js";
import { consoleIo, runCli, sysClock } from "./cli-kit.js";

let pool: Pool | undefined;
await runCli(async () => {
  const flags = parsePlanGrantFlags(process.argv.slice(2), { hosted: false, resolve });
  const target = assertLocalDatabaseUrl(process.env.DATABASE_URL ?? "");
  pool = new Pool({ connectionString: target.connectionString, max: 2 });
  const service = pool;
  await runPlanGrant(flags.mode, {
    input: { tenantId: flags.tenantId, request: flags.request }, target: describeDatabase(target),
    grant: (input) => planGrant({ service, clock: sysClock }, input),
    readGrant: (tenantId) => readGrantFacts(service, tenantId), ...consoleIo(),
  });
}, () => pool?.end());
