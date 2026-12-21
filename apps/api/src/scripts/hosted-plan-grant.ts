// Entry point (hosted): grant or clear a Hub plan (plans.md PL-21..PL-24).
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedPlanGrantArgs, runHostedPlanGrant } from "../hosted-plan-grant.js";
import { consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

let pool: ReturnType<typeof hostedPool> | undefined;
await runCli(async () => {
  const config = parseHostedPlanGrantArgs(process.argv.slice(2), process.env);
  pool = hostedPool(config.target, 2);
  await runHostedPlanGrant(config, { service: pool, checkBackup: hostedBackupChecker(pool, config.target.projectRef), ...consoleIo() });
}, () => pool?.end());
