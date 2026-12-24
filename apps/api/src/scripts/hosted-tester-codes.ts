// Entry point (hosted): make, list or revoke tester codes (plans.md PL-29).
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedTesterCodesArgs, runHostedTesterCodes } from "../tester-codes.js";
import { consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

let pool: ReturnType<typeof hostedPool> | undefined;
await runCli(async () => {
  const config = parseHostedTesterCodesArgs(process.argv.slice(2), process.env);
  pool = hostedPool(config.target, 2);
  await runHostedTesterCodes(config, { service: pool, checkBackup: hostedBackupChecker(pool, config.target.projectRef), ...consoleIo() });
}, () => pool?.end());
