// Shared boilerplate helpers for operator CLI scripts under src/scripts/.
import process from "node:process";
import { Pool } from "pg";
import { createRuntimePool } from "@zs/db";
import { findAuthUserByEmail, setAuthUserTenant } from "@zs/db/local-auth";
import { assertLocalDatabaseUrl } from "../config.js";
import { checkBackup, currentTables, readLedger } from "../hosted-backup.js";
import { assertHostedDatabaseUrl, redactSecrets } from "../hosted.js";
import { createSupabaseAuthAdmin } from "../supabase-auth-admin.js";

export const sysClock = { now: () => new Date() };
export const consoleIo = () => ({
  clock: sysClock, log: (l: string) => console.log(l), logError: (l: string) => console.error(l),
});
export async function runCli(fn: () => Promise<unknown>, close?: () => Promise<unknown> | undefined): Promise<void> {
  try { await fn(); }
  catch (e) { console.error(redactSecrets(e instanceof Error ? e.message : String(e))); process.exitCode = 1; }
  finally { await close?.(); }
}
export const hostedTarget = (envVar: string, role: "postgres" | "zs_migrator" | "zs_runtime") =>
  assertHostedDatabaseUrl(process.env[envVar] ?? "", { projectRef: process.env.ZS_TARGET_REF ?? "", role });
export const hostedBackupChecker = (pool: Pool, projectRef: string) => async (path: string) => checkBackup(path, {
  projectRef, ledger: await readLedger(pool), tables: await currentTables(pool),
  now: sysClock.now(), pgRestore: process.env.PG_RESTORE,
});
export const authAdminFor = (config: { readonly target: { readonly projectRef: string }; readonly serviceKey: string }) =>
  createSupabaseAuthAdmin({ projectRef: config.target.projectRef, serviceKey: config.serviceKey });
export const localPool = (max = 2) => {
  const target = assertLocalDatabaseUrl(process.env.DATABASE_URL ?? "");
  return { target, pool: new Pool({ connectionString: target.connectionString, max }) };
};
export const localAuthStub = (pool: Pool) => ({
  findUser: (email: string) => findAuthUserByEmail(pool, email),
  setTenantClaim: (userId: string, tenantId: string) => setAuthUserTenant(pool, userId, tenantId),
});
export function requireCliPool(urlVar: string, applicationName: string, usage?: string): Pool {
  const url = process.env[urlVar];
  if (!url) { console.error(usage ?? `Set ${urlVar} (and DATABASE_CA_CERT for a hosted database)`); process.exit(2); }
  const ca = process.env.DATABASE_CA_CERT;
  return createRuntimePool({
    connectionString: url, max: 1, applicationName,
    onError: (s) => console.error("Database pool error", s),
    ...(ca === undefined ? {} : { ssl: { ca, rejectUnauthorized: true } }),
  });
}
