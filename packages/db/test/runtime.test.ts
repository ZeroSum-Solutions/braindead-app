import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { createScopedDatabase, type Transaction } from "../src/scoped.js";
import { testAdminUrl } from "../src/testing.js";
import { denySql, expectCode, useTwoTenantDb, withPool } from "./helpers.js";

const t = useTwoTenantDb();

it("blocks role escalation, direct mutations, privileged pool, and forged tenant writes", async () => {
  await t.a.run(async (tx) => {
    await tx.query("reset role");
    expect((await tx.query("select tenant_id from tenants")).rows).toEqual([{ tenant_id: t.a.id }]);
    expect((await tx.query("select session_user")).rows[0]).toEqual({ session_user: "zs_runtime" });
  });
  await denySql(t.a, "42501", [
    "set role service_role", "set role zs_dispatcher", "update tenants set name='forged'",
    ["insert into actions(tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)"
      + " values($1,$2,$3,'forged','{}','{}',$4,'{}','2026-10-17')", [t.a.id, randomUUID(), randomUUID(), randomUUID()]],
    ["insert into outbox(tenant_id,id,action_id,event_type,payload,created_at) values($1,$2,$3,'forged','{}','2026-10-17')",
      [t.a.id, randomUUID(), randomUUID()]],
  ]);
  await expect(createScopedDatabase(t.db.pool).tenant(t.a.id, (tx) => tx.query("select 1")))
    .rejects.toThrow("unprivileged LOGIN");
  expect(await t.s.one(`SELECT r.rolbypassrls,r.rolsuper,p.prosecdef,p.proconfig, r.oid<>c.relowner AS not_table_owner,
    EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl WHERE grantee=0) AS public_execute
    FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner JOIN pg_class c ON c.oid='actions'::regclass
    WHERE p.proname='record_action_and_event'`)).toMatchObject({
    rolbypassrls: false, rolsuper: false, prosecdef: true,
    proconfig: ["search_path=pg_catalog, pg_temp"], not_table_owner: true, public_execute: false,
  });
  await expectCode(t.a.exec(
    "select public.record_action_and_event($1,$2,$3,'forged',$4,'{}',$5,$6,'{}','2026-10-17',$7,'forged','{}')",
    [t.b.id, randomUUID(), randomUUID(), JSON.stringify({ tenantId: t.b.id }),
      JSON.stringify({ tenantId: t.b.id, id: randomUUID() }), randomUUID(), randomUUID()]), "42501");
});

it.each(["postgres://postgres:password@localhost:55433/postgres",
  "postgresql://postgres@[::1]:55434/postgres", "postgres://postgres@127.0.0.2:60000/postgres",
])("accepts safe loopback URL without connecting: %s", (v) => expect(testAdminUrl(v).href).toBe(new URL(v).href));

it("keeps named statements usable and resets session state between borrowers", () =>
  withPool(new Pool({ connectionString: t.db.runtimePool.options.connectionString, max: 1 }), async (single) => {
    const scoped = createScopedDatabase(single), pids = new Set<number>();
    const named = (tx: Transaction, n: number) => tx.query<{ n: number; pid: number }>({
      name: "zs_named_probe", text: "select $1::int as n, pg_backend_pid() as pid", values: [n] });
    const seen = async (n: number) => {
      const { rows } = await scoped.tenant(t.a.id, (tx) => named(tx, n)); expect(rows[0]?.n).toBe(n); pids.add(rows[0]!.pid);
    };
    await seen(1);
    await expect(scoped.tenant(t.a.id, async (tx) => {
      pids.add((await named(tx, 2)).rows[0]!.pid); throw new Error("roll back");
    })).rejects.toThrow("roll back");
    await seen(3);
    await scoped.tenant(t.a.id, async (tx) => {
      await named(tx, 4); await tx.query("select set_config('app.tenant_id',$1,false)", [t.b.id]);
      await tx.query("set session work_mem='7MB'; set session role authenticated; create temp table zs_reset_probe (x int);"
        + "declare zs_reset_cursor cursor with hold for select 1; listen zs_reset_channel; select pg_advisory_lock(4242)");
    });
    const r = (await single.query(`select pg_backend_pid() as pid, current_setting('app.tenant_id',true) as tenant,
      setting = reset_val as work_mem_reset, current_user::text as role, to_regclass('pg_temp.zs_reset_probe')::text as probe,
      (select count(*)::int from pg_cursors) as cursors, (select count(*)::int from pg_listening_channels()) as channels,
      (select count(*)::int from pg_locks where locktype='advisory' and pid=pg_backend_pid()) as advisory,
      (select count(*)::int from pg_prepared_statements where name='zs_named_probe') as prepared
      from pg_settings where name='work_mem'`)).rows[0];
    expect(r).toMatchObject({ tenant: "", work_mem_reset: true, role: "zs_runtime", probe: null,
      cursors: 0, channels: 0, advisory: 0, prepared: 1 });
    pids.add(r.pid); await seen(5); expect(pids.size).toBe(1);
  }));
