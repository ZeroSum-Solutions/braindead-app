import { Pool } from "pg";
import { expect, it } from "vitest";
import { assertRuntimeLogin } from "../src/runtime-login.js";
import { plantedLoginName, useDb, withClient, withPool } from "./helpers.js";

const t = useDb();
const refuse = (pool: Pool) => expect(assertRuntimeLogin(pool)).rejects.toThrow(/Refusing to start/);
const who = async (p: Pool) => (await p.query("SELECT session_user::text AS login, current_user::text AS role")).rows[0];

it("refuses superuser, BYPASSRLS service_role, and missing pg_stat_activity row; accepts runtime login", async () => {
  for (const p of [t.db.pool, t.db.servicePool,
    { query: async () => ({ rows: [{ login: null, rolsuper: false, rolbypassrls: false }] }) } as unknown as Pool]) await refuse(p);
  await expect(assertRuntimeLogin(t.db.runtimePool)).resolves.toBeUndefined();
});

it("refuses a superuser login that sets role to the runtime role in the URL options", () => {
  const url = new URL(t.db.url); url.searchParams.set("options", "-c role=authenticated");
  return withPool(new Pool({ connectionString: url.href, max: 1 }), async (pool) => {
    const r = await who(pool); expect(r.role).toBe("authenticated"); expect(r.login).not.toBe("authenticated"); await refuse(pool);
  });
});

it.each([
  ["SET SESSION AUTHORIZATION to runtime", "SET SESSION AUTHORIZATION zs_runtime", { login: "zs_runtime", role: "zs_runtime" }],
  ["SET SESSION AUTHORIZATION then SET ROLE", "SET SESSION AUTHORIZATION zs_runtime; SET ROLE authenticated",
    { login: "zs_runtime", role: "authenticated" }],
  ["SET ROLE to runtime", "SET ROLE zs_runtime", { role: "zs_runtime" }],
] as const)("refuses a superuser login that ran %s", (_, setup, expected) =>
  withPool(new Pool({ connectionString: t.db.url, max: 1 }), async (pool) => {
    await withClient(pool, (c) => c.query(setup)); expect(await who(pool)).toMatchObject(expected); await refuse(pool);
  }));

it.each([
  ["CREATEROLE (hosted migrator)", "CREATEROLE", () => ""],
  ["owning a table in public", "", (r: string) => `CREATE TABLE public.${r}_owned (id int); ALTER TABLE public.${r}_owned OWNER TO ${r}`],
  ["reaching zs_dispatcher", "", (r: string) => `GRANT zs_dispatcher TO ${r}`],
] as const)("refuses a login %s", async (_label, attrs, setup) => {
  const role = plantedLoginName(), url = new URL(t.db.url); url.username = role; url.password = "";
  await t.db.pool.query(`CREATE ROLE ${role} LOGIN ${attrs}; GRANT authenticated TO ${role}; ${setup(role)}`);
  try { await withPool(new Pool({ connectionString: url.href, max: 1 }), refuse); }
  finally { await t.db.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); }
});
