// Entry point: `pnpm --filter @zs/api outreach:connect-mailbox` (outreach-sequencer.md OS-2, OS-3).
import { randomUUID } from "node:crypto";
import process from "node:process";
import { createGmailClient, createGoogleClient, createOutreachOperator } from "@zs/core";
import { assertRuntimeLogin } from "@zs/db";
import { openScopedDb } from "../delivery/worker-kit.js";
import { redactSecrets } from "../hosted.js";
import { checkOutreachDatabaseUrl } from "../outreach/config.js";
import {
  CONNECT_MAILBOX_USAGE, ConnectFailed, connectMailbox, disconnectMailbox,
  OUTREACH_GMAIL_SCOPES, parseConnectEnv, parseConnectMailboxArgs,
} from "../outreach/connect-mailbox.js";
import { requireCliPool, sysClock } from "./cli-kit.js";

const args = parseConnectMailboxArgs(process.argv.slice(2));
if (!args) { console.error(CONNECT_MAILBOX_USAGE); process.exit(2); }
const s = process.env;
const required = args.disconnect
  ? ["OUTREACH_RUNTIME_DATABASE_URL"]
  : ["OUTREACH_GOOGLE_CLIENT_ID", "OUTREACH_GOOGLE_CLIENT_SECRET", "OUTREACH_RUNTIME_DATABASE_URL"];
const missing = required.filter((name) => !s[name]);
if (missing.length > 0) { console.error(`Set ${missing.join(", ")}`); process.exit(2); }

const pool = requireCliPool("OUTREACH_RUNTIME_DATABASE_URL", "zs-outreach-connect");
try {
  checkOutreachDatabaseUrl("OUTREACH_RUNTIME_DATABASE_URL", s.OUTREACH_RUNTIME_DATABASE_URL ?? "", s.DATABASE_CA_CERT);
  const env = parseConnectEnv(s);
  await assertRuntimeLogin(pool);
  const db = openScopedDb(pool);
  const operator = createOutreachOperator(
    { db, clock: sysClock, generateId: randomUUID, outreach: { tenants: env.tenants } }, args.tenantId,
  );
  const deps = {
    env, operator,
    gmail: createGmailClient({ config: s.OUTREACH_GMAIL_BASE_URL ? { baseUrl: s.OUTREACH_GMAIL_BASE_URL } : {} }),
    makeGoogle: (redirectUrl: string) => createGoogleClient({
      config: {
        clientId: s.OUTREACH_GOOGLE_CLIENT_ID ?? "", clientSecret: s.OUTREACH_GOOGLE_CLIENT_SECRET ?? "", redirectUrl,
        scopes: [...OUTREACH_GMAIL_SCOPES], ...(s.GOOGLE_TOKEN_BASE_URL ? { tokenBaseUrl: s.GOOGLE_TOKEN_BASE_URL } : {}),
      },
    }),
    checkTenant: async (tenantId: string) => {
      const q = await db.tenant(tenantId, (tx) => tx.query("SELECT 1 FROM business_profiles WHERE tenant_id=$1", [tenantId]));
      if (q.rowCount !== 1) throw new Error("The tenant has no business profile in this database");
    },
    print: (line: string) => console.log(line),
  };
  await (args.disconnect ? disconnectMailbox(args, deps) : connectMailbox(args, deps));
} catch (e) {
  console.error(e instanceof ConnectFailed ? `${e.code}: ${e.message}` : redactSecrets(e instanceof Error ? e.message : String(e)));
  process.exitCode = 1;
} finally {
  await pool.end();
}
