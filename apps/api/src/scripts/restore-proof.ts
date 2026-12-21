// Entry point (owner-run): restore a db:hosted-backup archive into a throwaway local DB and verify it.
import { resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { restoreProof } from "../restore-proof.js";
import { runCli, sysClock } from "./cli-kit.js";

const { values } = parseArgs({
  options: { backup: { type: "string" }, "project-ref": { type: "string" }, keep: { type: "boolean", default: false } },
});
if (!values.backup) throw new Error("Pass --backup <file>");
await runCli(async () => {
  const report = await restoreProof({
    archivePath: resolve(values.backup!),
    expectedProjectRef: values["project-ref"] ?? process.env.ZS_TARGET_REF ?? "",
    adminUrl: process.env.RESTORE_ADMIN_URL ?? "", clock: sysClock,
    pgRestore: process.env.PG_RESTORE, searchPath: process.env.PATH, keep: values.keep,
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
});
