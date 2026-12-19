// Entry point (hosted): create a tenant and its pending owner on session pooler (port 5432).
import { randomUUID } from "node:crypto";
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedTenantCreateArgs, runHostedTenantCreate } from "../hosted-tenant-create.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";
import { consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

let pool: ReturnType<typeof hostedPool> | undefined;
await runCli(async () => {
  const config = parseHostedTenantCreateArgs(process.argv.slice(2), process.env);
  pool = hostedPool(config.target, 3);
  await runHostedTenantCreate(config, {
    service: pool,
    auth: createSupabaseAuthAdmin({ projectRef: config.target.projectRef, serviceKey: config.serviceKey }),
    checkBackup: hostedBackupChecker(pool, config.target.projectRef),
    generateId: randomUUID, ...consoleIo(),
  });
}, () => pool?.end());
