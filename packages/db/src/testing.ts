import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { installAuthStub } from "./local-auth.js";
import { migrate } from "./migrate.js";
import { asService, createScopedDatabase, type ScopedDatabase, type Transaction } from "./scoped.js";

export {
  endAuthSession, findAuthUserByEmail, installAuthStub, readAuthUserTenant, setAuthUserTenant, startAuthSession, upsertAuthUser,
  type LocalAuthUser, type LocalAuthUserRecord,
} from "./local-auth.js";

const DEFAULT_URL = "postgres://postgres@127.0.0.1:55432/postgres";
const DEFAULT_MIGRATIONS = new URL("../../../supabase/migrations/", import.meta.url);
const LOCAL_AUTH_FILE = new URL("./local-auth.ts", import.meta.url);
const templateLocks = new Map<string, Promise<string>>();

function templateDbName(): string {
  const hash = createHash("sha256");
  const dir = fileURLToPath(DEFAULT_MIGRATIONS);
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    hash.update(name).update("\0").update(readFileSync(`${dir}/${name}`)).update("\0");
  }
  hash.update(readFileSync(fileURLToPath(LOCAL_AUTH_FILE)));
  return `zs_tmpl_${hash.digest("hex").slice(0, 12)}`;
}
async function ensureTestLogins(admin: Pool): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('zs-business:test-logins',0))");
    for (const [login, role] of [["zs_runtime", "authenticated"], ["zs_service", "service_role"]] as const) {
      await client.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${login}') THEN
          CREATE ROLE ${login} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${login}' AND (NOT rolcanlogin OR NOT rolinherit OR rolsuper
          OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
          OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member='${login}'::regrole AND roleid <> '${role}'::regrole) THEN
          RAISE EXCEPTION 'Unsafe test login role ${login}'; END IF;
      END $$; GRANT ${role} TO ${login};`);
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
}
async function ensureTemplateDb(base: URL): Promise<string> {
  const tmpl = templateDbName(), key = `${base.href}|${tmpl}`;
  const existing = templateLocks.get(key);
  if (existing) return existing;
  const work = (async () => {
    const admin = new Pool({ connectionString: base.href, max: 2 });
    const client = await admin.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended('zs-business:template-db',0))");
      const found = await client.query<{ ok: boolean }>("SELECT datistemplate AS ok FROM pg_database WHERE datname=$1", [tmpl]);
      if (!found.rows[0]?.ok) {
        if (found.rowCount) await client.query(`DROP DATABASE "${tmpl}" WITH (FORCE)`);
        await client.query(`CREATE DATABASE "${tmpl}"`);
        const tUrl = new URL(base); tUrl.pathname = `/${tmpl}`;
        const tp = new Pool({ connectionString: tUrl.href, max: 1 });
        try { await migrate(tp); await ensureTestLogins(admin); await installAuthStub(tp); }
        catch (e) { await tp.end().catch(() => undefined); await client.query(`DROP DATABASE IF EXISTS "${tmpl}" WITH (FORCE)`); throw e; }
        await tp.end();
        for (let i = 0; i < 50; i += 1) {
          if ((await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1", [tmpl])).rows[0]?.n === 0) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await client.query(`ALTER DATABASE "${tmpl}" WITH is_template = true`);
      } else await ensureTestLogins(admin);
      return tmpl;
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtextextended('zs-business:template-db',0))").catch(() => undefined);
      client.release();
      await admin.end();
    }
  })();
  templateLocks.set(key, work);
  work.catch(() => templateLocks.delete(key));
  return work;
}
export interface TestDatabase {
  name: string; url: string; pool: Pool; runtimePool: Pool; servicePool: Pool; db: ScopedDatabase;
  migrator?: string; close(): Promise<void>;
}
export interface TestDatabaseOptions { migrations?: URL; nonSuperuserMigrator?: boolean; authStub?: boolean }
export interface TenantFixture { tenantId: string; run<T>(work: (tx: Transaction) => Promise<T>): Promise<T> }
export interface TwoTenantFixture { a: TenantFixture; b: TenantFixture; service<T>(work: (tx: Transaction) => Promise<T>): Promise<T> }

/** Hard boundary: refuses anything outside a loopback /postgres test cluster on a non-production port. */
export function testAdminUrl(value = process.env.ZS_TEST_DATABASE_URL ?? DEFAULT_URL): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid test database URL"); }
  const host = url.hostname.toLowerCase(), port = Number(url.port);
  const loopback = host === "localhost" || host === "[::1]"
    || (/^127(?:\.(?:\d{1,3})){3}$/.test(host) && host.split(".").every((p) => Number(p) <= 255));
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !loopback || !url.port
    || ["5432", "54322"].includes(url.port) || port < 1 || port > 65535 || url.pathname !== "/postgres" || url.search || url.hash)
    throw new Error("Tests require a dedicated loopback /postgres cluster on a non-production port without URL options");
  return url;
}
const ensurePlatformRoleSql = (name: string, bypass: string) => `BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${name}') THEN
  CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION ${bypass}; END IF;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END;`;

export async function createTestDatabase(adminUrl?: string, options: TestDatabaseOptions = {}): Promise<TestDatabase> {
  const base = testAdminUrl(adminUrl), admin = new Pool({ connectionString: base.href, max: 1 });
  const suffix = randomUUID().replaceAll("-", ""), name = `zs_test_${suffix}`;
  const migrator = options.nonSuperuserMigrator ? `zs_test_migrator_${suffix}` : undefined;
  const dbUrl = new URL(base); dbUrl.pathname = `/${name}`;
  const loginUrl = (u: string) => { const url = new URL(dbUrl); url.username = u; url.password = ""; return url.href; };
  const pool = new Pool({ connectionString: dbUrl.href, max: 5 });
  const runtimePool = new Pool({ connectionString: loginUrl("zs_runtime"), max: 5 });
  const servicePool = new Pool({ connectionString: loginUrl("zs_service"), max: 5 });
  let created = false, migratorCreated = false, closed = false;
  const onIdleError = (e: Error & { code?: string }) => { if (!(closed && e.code === "57P01")) throw e; };
  for (const p of [pool, runtimePool, servicePool]) p.on("error", onIdleError);
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    try { await Promise.all([pool.end(), runtimePool.end(), servicePool.end()]); } finally {
      try {
        if (created) {
          for (let i = 0; i < 50; i += 1) {
            if ((await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1", [name])).rows[0]?.n === 0) break;
            await new Promise((r) => setTimeout(r, 20));
          }
          await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
        }
        if (migratorCreated) await admin.query(`DROP ROLE "${migrator}"`);
      } finally { await admin.end(); }
    }
  }
  try {
    if (migrator) {
      await admin.query(`DO $$ BEGIN ${ensurePlatformRoleSql("authenticated", "NOBYPASSRLS")} ${ensurePlatformRoleSql("service_role", "BYPASSRLS")} END $$`);
      await admin.query(`CREATE ROLE "${migrator}" LOGIN INHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      migratorCreated = true;
      for (const r of ["zs_dispatcher", "zs_function_owner", "zs_rate_limiter"])
        await admin.query(`DO $$ BEGIN IF current_setting('server_version_num')::int >= 160000
          AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${r}') THEN
          EXECUTE 'GRANT ${r} TO "${migrator}" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'; END IF; END $$`);
    }
    const canClone = !migrator && !options.migrations && (options.authStub ?? true);
    if (canClone) {
      const tmpl = await ensureTemplateDb(base);
      for (let i = 0; ; i += 1) {
        try { await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${tmpl}"`); break; }
        catch (e) { if ((e as { code?: string }).code !== "55006" || i >= 40) throw e; await new Promise((r) => setTimeout(r, 25)); }
      }
      created = true;
    } else {
      await admin.query(`CREATE DATABASE "${name}"${migrator ? ` OWNER "${migrator}"` : ""}`);
      created = true;
      if (migrator) {
        const mp = new Pool({ connectionString: loginUrl(migrator), max: 1 });
        try { await migrate(mp, options.migrations); } finally { await mp.end(); }
      } else await migrate(pool, options.migrations);
      await ensureTestLogins(admin);
      if (options.authStub ?? true) await installAuthStub(pool);
    }
    return { name, url: dbUrl.href, pool, runtimePool, servicePool, db: createScopedDatabase(runtimePool), ...(migrator ? { migrator } : {}), close };
  } catch (e) { await close(); throw e; }
}
export async function withTestDatabase<T>(work: (db: TestDatabase) => Promise<T>, adminUrl?: string, opts?: TestDatabaseOptions): Promise<T> {
  const database = await createTestDatabase(adminUrl, opts);
  try { return await work(database); } finally { await database.close(); }
}
export async function createTwoTenantFixture(database: TestDatabase): Promise<TwoTenantFixture> {
  const a = randomUUID(), b = randomUUID();
  await asService(database.servicePool, (tx) => tx.query("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2),($3,$4)", [a, "Tenant A", b, "Tenant B"]));
  const t = (tenantId: string): TenantFixture => ({ tenantId, run: (work) => database.db.tenant(tenantId, work) });
  return { a: t(a), b: t(b), service: (work) => asService(database.servicePool, work) };
}
