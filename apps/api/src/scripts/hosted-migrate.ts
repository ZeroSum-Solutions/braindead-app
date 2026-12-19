// Entry point (hosted): apply supabase/migrations as zs_migrator (session pooler, port 5432).
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { migrate } from "@zs/db";
import { checkBackup } from "../hosted-backup.js";
import { runHostedMigrate } from "../hosted-migrate-run.js";
import { describeHosted, hostedPool } from "../hosted.js";
import { consoleIo, hostedTarget, runCli, sysClock } from "./cli-kit.js";

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false }, apply: { type: "boolean", default: false },
    backup: { type: "string" }, receipt: { type: "string" }, migrations: { type: "string" },
  },
});
if (values["dry-run"] === values.apply) throw new Error("Pass exactly one of --dry-run or --apply");
if (values.apply && (!values.backup || !values.receipt)) throw new Error("--apply needs --backup <file> and --receipt <file>");

const target = hostedTarget("MIGRATOR_DATABASE_URL", "zs_migrator");
const directory = values.migrations
  ? pathToFileURL(resolve(values.migrations) + "/")
  : new URL("../../../../supabase/migrations/", import.meta.url);
const pool = hostedPool(target, 1);
await runCli(() => runHostedMigrate(
  values.apply ? { mode: "apply", backupPath: resolve(values.backup!), receiptPath: resolve(values.receipt!) } : { mode: "dry-run" },
  {
    pool, target: describeHosted(target), migrate: (options) => migrate(pool, directory, options),
    checkBackup: (path, ledger, tables) => checkBackup(path, {
      projectRef: target.projectRef, ledger, tables, now: sysClock.now(), pgRestore: process.env.PG_RESTORE,
    }),
    ...consoleIo(),
  },
), () => pool.end());
