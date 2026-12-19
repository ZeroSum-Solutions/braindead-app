// Entry point (local): create a tenant and its pending owner (industry-templates.md IT-9).
import { randomUUID } from "node:crypto";
import process from "node:process";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import { readAuthUserTenant } from "@zs/db/local-auth";
import { assertLocalDatabaseUrl, describeDatabase } from "../config.js";
import { createTenant, readTenantState, runTenantCreate } from "../tenant-create.js";
import { consoleIo, localAuthStub, runCli, sysClock } from "./cli-kit.js";

let pool: Pool | undefined;
await runCli(async () => {
  const { values } = parseArgs({
    options: {
      key: { type: "string" }, name: { type: "string" }, "owner-email": { type: "string" },
      "time-zone": { type: "string" }, "dry-run": { type: "boolean", default: false },
    },
  });
  if (!values.key || !values.name || !values["owner-email"]) throw new Error("Pass --key <slug>, --name <name> and --owner-email <addr>");
  const target = assertLocalDatabaseUrl(process.env.DATABASE_URL ?? "");
  // Three connections at once: lock holder, open service transaction, and auth stub query.
  const service = new Pool({ connectionString: target.connectionString, max: 4 });
  pool = service;
  const deps = { service, clock: sysClock, generateId: randomUUID, auth: localAuthStub(service) };
  await runTenantCreate(values["dry-run"] ? { mode: "dry-run" } : { mode: "apply" }, {
    input: { key: values.key, name: values.name, ownerEmail: values["owner-email"], timeZone: values["time-zone"] },
    target: describeDatabase(target),
    create: (input) => createTenant(deps, input),
    readState: (tenantId, email) => readTenantState(service, tenantId, email),
    readTenantClaim: (userId) => readAuthUserTenant(service, userId), ...consoleIo(),
  });
}, () => pool?.end());
