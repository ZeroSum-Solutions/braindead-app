// Entry point (hosted): make <email> an owner of <tenant>.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { hostedPool } from "../hosted.js";
import { parseHostedProvisionArgs, runHostedProvisionOwner } from "../hosted-provision.js";
import { authAdminFor, consoleIo, hostedBackupChecker, runCli } from "./cli-kit.js";

const config = parseHostedProvisionArgs(process.argv.slice(2), process.env), pool = hostedPool(config.target, 2);
await runCli(() => runHostedProvisionOwner(config, {
  service: pool, auth: authAdminFor(config), checkBackup: hostedBackupChecker(pool, config.target.projectRef),
  generateId: randomUUID, ...consoleIo(),
}), () => pool.end());
