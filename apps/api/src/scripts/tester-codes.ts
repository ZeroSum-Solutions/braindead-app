// Entry point (local): make, list or revoke tester codes (plans.md PL-29).
import { resolve } from "node:path";
import process from "node:process";
import type { Pool } from "pg";
import { describeDatabase } from "../config.js";
import { parseTesterCodesFlags, runTesterCodes } from "../tester-codes.js";
import { consoleIo, localPool, runCli } from "./cli-kit.js";

let pool: Pool | undefined;
await runCli(async () => {
  const flags = parseTesterCodesFlags(process.argv.slice(2), { hosted: false, resolve });
  const opened = localPool(2);
  pool = opened.pool;
  await runTesterCodes(flags, { service: opened.pool, target: describeDatabase(opened.target), ...consoleIo() });
}, () => pool?.end());
