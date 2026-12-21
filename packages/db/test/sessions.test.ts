import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  endAuthSession, findAuthUserByEmail, installAuthStub, readAuthUserTenant, setAuthUserTenant, startAuthSession, upsertAuthUser,
} from "../src/local-auth.js";
import { withTestDatabase } from "../src/testing.js";
import { denySql, expectCode, listMigrations, MIGRATIONS_DIR, useTwoTenantDb, withStagedDb } from "./helpers.js";

const NOW = new Date("2026-10-19T08:00:00.000Z");
const t = useTwoTenantDb();
const isLive = async (sid: string | null, uid: string | null, now: Date | null = NOW) =>
  (await t.a.one<{ live: boolean }>("SELECT zs_local_auth.session_is_live($1,$2,$3) AS live", [sid, uid, now])).live;
const newUser = () => upsertAuthUser(t.db.pool, { email: `${randomUUID()}@example.com` });

describe("auth stub, session_is_live, hosted migration, and tenant_members", () => {
  it("handles sign-out, wrong/unknown/null args, clock not_after, bans, and deleted users", async () => {
    const [u, other] = [await newUser(), await newUser()];
    const sid = await startAuthSession(t.db.pool, u, { notAfter: new Date("2026-10-19T09:00:00.000Z") });
    expect(await isLive(sid, u)).toBe(true);
    for (const a of [[sid, other], [randomUUID(), u], [null, u], [sid, null], [sid, u, null]] as [string | null, string | null, Date?][])
      expect(await isLive(...a)).toBe(false);
    expect([await isLive(sid, u, new Date("2026-10-19T08:59:59.000Z")), await isLive(sid, u, new Date("2026-10-19T09:00:00.000Z"))])
      .toEqual([true, false]);
    await t.db.pool.query("UPDATE auth.users SET banned_until='2026-10-19T10:00:00Z' WHERE id=$1", [u]);
    expect(await isLive(sid, u, new Date("2026-10-19T08:30:00.000Z"))).toBe(false);
    await t.db.pool.query("UPDATE auth.users SET banned_until=NULL, deleted_at=$2 WHERE id=$1", [u, NOW]);
    expect(await isLive(sid, u)).toBe(false);
    const live = await newUser(), s2 = await startAuthSession(t.db.pool, live);
    expect(await isLive(s2, live)).toBe(true); await endAuthSession(t.db.pool, s2); expect(await isLive(s2, live)).toBe(false);
  });

  it("denies runtime auth.* access, keeps zero non-owner grants, and keeps RLS on with no policies", async () => {
    await denySql(t.a, "42501", ["SELECT 1 FROM auth.sessions", "SELECT 1 FROM auth.users"]);
    expect((await t.db.pool.query("SELECT 1 FROM information_schema.column_privileges WHERE table_schema='auth'"
      + " AND grantee NOT IN (SELECT tableowner FROM pg_tables WHERE schemaname='auth')")).rowCount).toBe(0);
    await startAuthSession(t.db.pool, await newUser());
    expect((await t.db.pool.query("SELECT c.relname, c.relrowsecurity,"
      + " (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid=c.oid) AS policies"
      + " FROM pg_class c WHERE c.relnamespace='auth'::regnamespace AND c.relkind='r' ORDER BY 1")).rows).toEqual([
      { relname: "sessions", relrowsecurity: true, policies: 0 }, { relname: "users", relrowsecurity: true, policies: 0 },
    ]);
    const reader = `zs_test_reader_${randomUUID().replaceAll("-", "")}`;
    await t.admin(async (c) => {
      await c.query(`CREATE ROLE ${reader} NOLOGIN; GRANT USAGE ON SCHEMA auth TO ${reader};`
        + ` GRANT SELECT ON auth.sessions, auth.users TO ${reader}; SET LOCAL ROLE ${reader}`);
      expect([(await c.query("SELECT count(*)::int AS n FROM auth.sessions")).rows[0].n,
        (await c.query("SELECT count(*)::int AS n FROM auth.users")).rows[0].n]).toEqual([0, 0]);
    }, true);
  });

  it("applies as non-superuser migrator without touching auth.*, and ships no auth.* references", async () => {
    await withStagedDb((n) => n < "20261019090000", async ({ db, migrateAs }) => {
      const owner = `zs_test_auth_admin_${randomUUID().replaceAll("-", "")}`;
      await db.pool.query(`CREATE ROLE ${owner} NOLOGIN`);
      try {
        await db.pool.query(`CREATE SCHEMA auth AUTHORIZATION ${owner};`
          + " CREATE TABLE auth.users (id uuid PRIMARY KEY, banned_until timestamptz, deleted_at timestamptz);"
          + " CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL, not_after timestamptz);"
          + ` ALTER TABLE auth.users OWNER TO ${owner}; ALTER TABLE auth.sessions OWNER TO ${owner};`
          + " ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY; ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;");
        const acl = () => db.pool.query("SELECT relname, relacl::text FROM pg_class WHERE relnamespace='auth'::regnamespace ORDER BY 1");
        const before = (await acl()).rows; await migrateAs(); expect((await acl()).rows).toEqual(before);
        expect((await db.pool.query("SELECT 1 FROM zs_internal.schema_migrations WHERE name LIKE '20261019090000%'")).rowCount).toBe(1);
      } finally { await db.pool.query(`DROP SCHEMA IF EXISTS auth CASCADE; DROP ROLE IF EXISTS ${owner}`); }
    }, { authStub: false, nonSuperuserMigrator: true });
    for (const name of await listMigrations())
      expect((await readFile(new URL(name, MIGRATIONS_DIR), "utf8")).replace(/--.*$/gm, ""), name)
        .not.toMatch(/\bauth\.(users|sessions)\b|ON SCHEMA auth\b|zs_session_reader/i);
  }, 30_000);

  it("refuses non-loopback pools, real Supabase auth schemas, and runtime tenant_members misuse", async () => {
    const pools = ["postgres://postgres@db.abcd.supabase.co:5432/postgres",
      "postgres://postgres@127.0.0.1:55432/zs_dev?host=db.example.com",
      "postgres://postgres@127.0.0.1:55432/zs_dev?hostaddr=203.0.113.7"].map((connectionString) => new Pool({ connectionString }))
      .concat(new Pool({ connectionString: "postgres://postgres@127.0.0.1:55432/zs_dev", host: "db.example.com" }));
    try {
      for (const p of pools) {
        for (const call of [() => installAuthStub(p), () => upsertAuthUser(p, { email: "a@example.com" }),
          () => startAuthSession(p, randomUUID()), () => endAuthSession(p, randomUUID()), () => findAuthUserByEmail(p, "a@example.com"),
          () => setAuthUserTenant(p, randomUUID(), randomUUID()), () => readAuthUserTenant(p, randomUUID())])
          await expect((async () => call())()).rejects.toThrow(/loopback/);
        expect(p.totalCount).toBe(0);
      }
    } finally { await Promise.all(pools.map((p) => p.end())); }
    await withTestDatabase(async (real) => {
      await real.pool.query("CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, encrypted_password text)");
      await expect(installAuthStub(real.pool)).rejects.toThrow(/real Supabase auth schema/);
    }, undefined, { authStub: false });
    const ins = (cols: string, vals: unknown[], r = t.a) =>
      r.exec(`INSERT INTO tenant_members (${cols}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(",")})`, vals);
    const base = "tenant_id,id,email,role,created_at,updated_at", id = randomUUID(), email = `${randomUUID()}@example.com`;
    await ins(base, [t.a.id, id, "pending@example.com", "staff", NOW, NOW]);
    await expectCode(ins(`${base},user_id`, [t.a.id, randomUUID(), "bound@example.com", "owner", NOW, NOW, randomUUID()]), "42501");
    await denySql(t.a, "42501", ["user_id = gen_random_uuid()", "email = 'other@example.com'", "tenant_id = tenant_id"]
      .map((s) => [`UPDATE tenant_members SET ${s} WHERE id=$1`, [id]] as const));
    await expectCode(ins(base, [t.a.id, randomUUID(), "Mixed@Example.com", "staff", NOW, NOW]), "23514");
    await ins(base, [t.a.id, randomUUID(), email, "staff", NOW, NOW]);
    await expectCode(ins(base, [t.a.id, randomUUID(), email, "staff", NOW, NOW]), "23505");
    await ins(base, [t.b.id, randomUUID(), email, "owner", NOW, NOW], t.b);
  });
});
