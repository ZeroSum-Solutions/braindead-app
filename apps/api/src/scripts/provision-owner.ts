// Entry point (local): make <email> an owner of <tenant>.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { readAuthUserTenant } from "@zs/db/local-auth";
import { assertLocalDatabaseUrl, describeDatabase } from "../config.js";
import { provisionOwner, readMemberByEmail, runProvisionOwner } from "../provision-owner.js";
import { consoleIo, localAuthStub, runCli, sysClock } from "./cli-kit.js";

const { values } = parseArgs({
  options: {
    tenant: { type: "string" }, email: { type: "string" },
    "dry-run": { type: "boolean", default: false }, apply: { type: "boolean", default: false }, receipt: { type: "string" },
  },
});
if (!values.tenant || !values.email) throw new Error("Pass --tenant <uuid> and --email <addr>");
if (values["dry-run"] === values.apply) throw new Error("Pass exactly one of --dry-run or --apply");
if (values.apply && !values.receipt) throw new Error("--apply needs --receipt <file>");
if (values["dry-run"] && values.receipt) throw new Error("--receipt goes with --apply only");

const target = assertLocalDatabaseUrl(process.env.DATABASE_URL ?? "");
const pool = new Pool({ connectionString: target.connectionString, max: 2 });
const deps = { service: pool, clock: sysClock, generateId: randomUUID, auth: localAuthStub(pool) };
await runCli(() => runProvisionOwner(
  values.apply ? { mode: "apply", receiptPath: resolve(values.receipt!) } : { mode: "dry-run" },
  {
    input: { tenantId: values.tenant!, email: values.email! }, target: describeDatabase(target),
    provision: (input) => provisionOwner(deps, input),
    readMember: (tenantId, email) => readMemberByEmail(pool, tenantId, email),
    readTenantClaim: (userId) => readAuthUserTenant(pool, userId), ...consoleIo(),
  },
), () => pool.end());
