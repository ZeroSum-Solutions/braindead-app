// Entry point (hosted): make <email> an owner of <tenant>.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedProvisionArgs, runHostedProvisionOwner } from "../hosted-provision.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import { consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

const config = parseHostedProvisionArgs(process.argv.slice(2), process.env);
const pool = hostedPool(config.target, 2);
await runCli(() => runHostedProvisionOwner(config, {
  service: pool,
  auth: createSupabaseAuthAdmin({ projectRef: config.target.projectRef, serviceKey: config.serviceKey }),
  checkBackup: hostedBackupChecker(pool, config.target.projectRef),
  generateId: randomUUID, ...consoleIo(),
}), () => pool.end());
