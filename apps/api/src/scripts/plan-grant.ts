// Entry point (local): grant or clear a Hub plan (plans.md PL-21..PL-24).
import { resolve } from "node:path";
import process from "node:process";
import type { Pool } from "pg";
import { describeDatabase } from "../config.js";
import { parsePlanGrantFlags, planGrant, readGrantFacts, runPlanGrant } from "../plan-grant.js";
import { consoleIo, localPool, runCli, sysClock } from "./cli-kit.js";

let pool: Pool | undefined;
await runCli(async () => {
  const flags = parsePlanGrantFlags(process.argv.slice(2), { hosted: false, resolve });
  const opened = localPool(2);
  pool = opened.pool;
  await runPlanGrant(flags.mode, {
    input: { tenantId: flags.tenantId, request: flags.request }, target: describeDatabase(opened.target),
    grant: (input) => planGrant({ service: opened.pool, clock: sysClock }, input),
    readGrant: (tenantId) => readGrantFacts(opened.pool, tenantId), ...consoleIo(),
  });
}, () => pool?.end());
