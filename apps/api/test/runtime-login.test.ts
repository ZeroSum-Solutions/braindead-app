import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { ensureRuntimeLogin } from "../src/seed/runtime-login.js";

let database: TestDatabase;
const roles: string[] = [];
beforeAll(async () => { database = await createTestDatabase(); });
afterAll(async () => { for (const n of roles) await database?.pool.query(`DROP ROLE IF EXISTS ${n}`); await database?.close(); });
const role = async (attrs: string) => {
  const name = `zs_t_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  roles.push(name);
  await database.pool.query(`CREATE ROLE ${name} LOGIN ${attrs}`);
  return name;
};

describe("ensureRuntimeLogin", () => {
  it("refuses unsafe logins and resets stored role settings in every database", async () => {
    for (const attr of ["SUPERUSER", "BYPASSRLS", "CREATEROLE"]) {
      const name = await role(attr);
      await expect(ensureRuntimeLogin(database.pool, name)).rejects.toThrow(/Unsafe runtime login/);
      expect((await database.pool.query("SELECT 1 FROM pg_auth_members WHERE member=$1::regrole", [name])).rowCount).toBe(0);
    }
    const name = await role("");
    await database.pool.query(`ALTER ROLE ${name} SET search_path = pg_temp, public`);
    await database.pool.query(`ALTER ROLE ${name} IN DATABASE "${database.name}" SET statement_timeout = 0`);
    await database.pool.query(`ALTER ROLE ${name} IN DATABASE postgres SET work_mem = '1GB'`);
    await ensureRuntimeLogin(database.pool, name);
    const { rows } = await database.pool.query(
      "SELECT rolconfig, pg_has_role(oid, 'authenticated', 'MEMBER') AS authenticated FROM pg_roles WHERE rolname=$1", [name]);
    expect([(await database.pool.query("SELECT 1 FROM pg_db_role_setting WHERE setrole=$1::regrole", [name])).rowCount, rows[0]])
      .toEqual([0, { rolconfig: null, authenticated: true }]);
  });
});
