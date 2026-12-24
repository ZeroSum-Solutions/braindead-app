import { describe, expect, it } from "vitest";
import { migrate } from "../src/index.js";
import { testAdminUrl, withTestDatabase } from "../src/testing.js";
import { denySql, expectCode, useTwoTenantDb, withTx } from "./helpers.js";
import { catalogTenantTables, seedTenantTables } from "./tenant-tables.js";

const WORKER_ONLY = new Set(["connection_attempts", "shopify_claims", "outreach_mailboxes", "inbound_emails"]);
const t = useTwoTenantDb();

describe("tenant isolation under actual runtime and privileged roles", () => {
  it("checks every public tenant table from the catalog, including future migrations", async () => {
    await t.db.pool.query("CREATE TABLE public.test_catalog_discovery(tenant_id uuid NOT NULL REFERENCES tenants(tenant_id),"
      + " id uuid DEFAULT gen_random_uuid(), name text NOT NULL); ALTER TABLE test_catalog_discovery ENABLE ROW LEVEL SECURITY;"
      + " ALTER TABLE test_catalog_discovery FORCE ROW LEVEL SECURITY; CREATE POLICY tenant_scope ON test_catalog_discovery"
      + " TO authenticated USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)"
      + " WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);"
      + " GRANT SELECT,INSERT,UPDATE,DELETE ON test_catalog_discovery TO authenticated,service_role;");
    const tables = await t.s.run(catalogTenantTables); expect(tables.length).toBeGreaterThan(0);
    const deferred = await t.s.run(async (tx) => (
      { a: await seedTenantTables(tx, t.a.id, tables), b: await seedTenantTables(tx, t.b.id, tables) }));
    for (const [role, list] of [[t.a, deferred.a], [t.b, deferred.b]] as const)
      for (const row of list) await role.exec(row.sql, row.params);
    for (const tb of tables) {
      expect(tb, tb.name).toMatchObject({ rls: true, forced: true, policy: true, public_grants: false });
      const n = `public."${tb.name.replaceAll('"', '""')}"`;
      const ok = (await t.s.one<{ ok: boolean }>("select has_table_privilege('authenticated',$1,'SELECT') as ok", [n])).ok;
      expect(ok, `${tb.name}: runtime SELECT`).toBe(!WORKER_ONLY.has(tb.name));
      if (ok) {
        expect(await t.a.count(`select * from ${n}`), tb.name).toBeGreaterThan(0);
        expect(await t.b.count(`select * from ${n} where tenant_id=$1`, [t.a.id]), tb.name).toBe(0);
      } else {
        await expectCode(t.a.exec(`select * from ${n}`), "42501", undefined, tb.name);
        await expectCode(t.b.exec(`select * from ${n} where tenant_id=$1`, [t.a.id]), "42501", undefined, tb.name);
      }
      // The service role cannot read push addresses or keys.
      const columns = tb.name === "alert_devices" ? "tenant_id" : "*";
      expect(await t.s.count(`select ${columns} from ${n} where tenant_id=$1`, [t.a.id]), tb.name).toBeGreaterThan(0);
      for (const [sql, params] of [[`update ${n} set tenant_id=tenant_id where tenant_id=$1`, [t.a.id]],
        [`delete from ${n} where tenant_id=$1`, [t.a.id]],
        [`update ${n} set tenant_id=$1 where tenant_id=$2`, [t.a.id, t.b.id]]] as const) {
        try { expect(await t.b.count(sql, [...params]), tb.name).toBe(0); }
        catch (e) { expect(e, tb.name).toMatchObject({ code: "42501" }); }
      }
    }
  });

  it("distinguishes logins, blocks actions/outbox mutations, reapplies migrations, strips defaults, isolates pool", async () => {
    const q = "select current_user, session_user, rolbypassrls, rolsuper from pg_roles where rolname=current_user";
    expect([await t.a.one(q), await t.s.one(q)]).toMatchObject([
      { current_user: "authenticated", session_user: "zs_runtime", rolbypassrls: false, rolsuper: false },
      { current_user: "service_role", session_user: "zs_service", rolbypassrls: true, rolsuper: false },
    ]);
    await denySql(t.b, "42501", ["actions", "outbox"].flatMap((tb) => [`delete from ${tb}`, `update ${tb} set payload='{}'`]));
    await migrate(t.db.pool); expect(await t.a.count("select * from tenants")).toBe(1);
    await withTestDatabase(async (db) => {
      await db.pool.query("drop schema public cascade; create schema public; drop schema zs_internal cascade;"
        + "alter default privileges in schema public grant all on tables to authenticated;");
      await migrate(db.pool);
      expect(await db.db.tenant(t.a.id, async (tx) => (await tx.query("select has_table_privilege(current_user,'actions','TRUNCATE')"
        + " as truncate, has_table_privilege(current_user,'actions','UPDATE') as update,"
        + " has_table_privilege(current_user,'actions','INSERT') as insert")).rows[0]))
        .toEqual({ truncate: false, update: false, insert: false });
    });
    expect([await t.a.rows("select tenant_id from tenants"), await t.b.rows("select tenant_id from tenants")])
      .toEqual([[{ tenant_id: t.a.id }], [{ tenant_id: t.b.id }]]);
    expect(await withTx(t.db.runtimePool, async (c) => (await c.query("select * from tenants")).rowCount,
      { rollback: true, setup: "set local role authenticated" })).toBe(0);
    let failedName = "";
    await expect(withTestDatabase(async (db) => { failedName = db.name; throw new Error("injected suite failure"); }))
      .rejects.toThrow("injected suite failure");
    expect(await t.s.count("select datname from pg_database where datname=$1", [failedName])).toBe(0);
    await Promise.all([0, 1].map(() => withTestDatabase(async (db) => expect(db.name).not.toBe(t.db.name))));
  });

  it.each(["postgres://postgres@127.0.0.1:5432/postgres", "postgres://postgres@127.0.0.1:54322/postgres",
    "postgres://postgres@remote.example:55432/postgres", "postgres://postgres@127.0.0.1:55432/production",
    "postgres://postgres@127.0.0.1:55432/postgres?host=remote.example",
  ])("rejects unsafe test cluster URL: %s", (url) => expect(() => testAdminUrl(url)).toThrow("dedicated"));
});
