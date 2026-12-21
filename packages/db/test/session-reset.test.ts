import { Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { createScopedDatabase, DatabaseUnavailable, type Transaction } from "../src/scoped.js";
import { useTwoTenantDb, withClient, withPool } from "./helpers.js";

const t = useTwoTenantDb();
const POST_RESET = "CLOSE ALL; SET SESSION AUTHORIZATION DEFAULT;";
const STATE_SQL = `select pg_backend_pid() as pid, coalesce(current_setting('zs.probe', true), '') as probe,
  coalesce(current_setting('app.tenant_id', true), '') as tenant, current_setting('application_name') as app, current_user::text as role,
  (select count(*)::int from pg_locks where locktype='advisory' and pid=pg_backend_pid()) as advisory,
  (select count(*)::int from pg_class where relnamespace=pg_my_temp_schema()) as temp,
  (select count(*)::int from pg_cursors) as cursors, (select count(*)::int from pg_listening_channels()) as listens,
  (select count(*)::int from pg_prepared_statements where from_sql) as prepared`;
const CLEAN = { probe: "", tenant: "", role: "zs_runtime", advisory: 0, temp: 0, cursors: 0, listens: 0, prepared: 0 };

function withResetPool(
  onReset: (run: () => Promise<unknown>) => Promise<unknown>,
  work: (pool: Pool, scoped: ReturnType<typeof createScopedDatabase>, failures: unknown[]) => Promise<void>,
) {
  const pool = new Pool({ connectionString: t.db.runtimePool.options.connectionString, max: 1 });
  const patched = new WeakSet<PoolClient>(), connect = pool.connect.bind(pool), failures: unknown[] = [];
  pool.connect = (async () => {
    const c = await connect();
    if (!patched.has(c)) {
      patched.add(c); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      c.query = ((...a: unknown[]) => (typeof a[0] === "string" && a[0].startsWith(POST_RESET)
        ? onReset(() => q(...a)) : q(...a))) as typeof c.query;
    }
    return c;
  }) as typeof pool.connect;
  return withPool(pool, () => work(pool, createScopedDatabase(pool, { onResetFailure: (e) => failures.push(e) }), failures));
}
const swallow = (work: Parameters<typeof withResetPool>[1]) => withResetPool(async () => ({ rows: [] }), work);
const state = <T extends object = Record<string, unknown>>(pool: Pool, sql = STATE_SQL) =>
  withClient(pool, async (c) => (await c.query<T>(sql)).rows[0]!);
const pid = async (pool: Pool) => (await state<{ pid: number }>(pool, "select pg_backend_pid() as pid")).pid;
const txPid = async (tx: Transaction) => (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
const dirty = async (tx: Transaction, other: string) => {
  await tx.query("select set_config('zs.probe','dirty',false), set_config('app.tenant_id',$1,false)", [other]);
  await tx.query("set application_name='zs-dirty'; set session role authenticated; select pg_advisory_lock(4243)");
  await tx.query("create temp table zs_leak as select $1::text as tenant", [other]);
  await tx.query("declare zs_held cursor with hold for select tenant from zs_leak;"
    + " listen zs_leak_channel; prepare zs_leak_plan as select 1");
  return txPid(tx);
};

describe("scoped transaction session reset", () => {
  it("reports failed reset and discards conn", () => {
    let fail = true;
    return withResetPool((run) => (fail ? (fail = false, Promise.reject(new Error("reset failed"))) : run()), async (pool, scoped, f) => {
      const first = await scoped.tenant(t.a.id, txPid);
      expect(f).toHaveLength(1); expect(String(f[0])).toContain("reset failed"); expect(await pid(pool)).not.toBe(first);
      await scoped.tenant(t.a.id, async () => undefined); expect(f).toHaveLength(1);
    });
  });

  it("cleans on skipped post-commit reset, throws, 22012, tx-local scope, and deferred violations", () =>
    swallow(async (pool, scoped, f) => {
      const first = await scoped.tenant(t.a.id, (tx) => dirty(tx, t.b.id));
      const r = await state(pool); expect(r).toMatchObject({ pid: first, ...CLEAN }); expect(r.app).not.toBe("zs-dirty");
      const thrown = new Error("work failed");
      await expect(scoped.tenant(t.a.id, async (tx) => { await dirty(tx, t.b.id); throw thrown; })).rejects.toBe(thrown);
      expect(await state(pool)).toMatchObject({ pid: first, ...CLEAN });
      await expect(scoped.tenant(t.a.id, async (tx) => { await dirty(tx, t.b.id); await tx.query("select 1/0"); }))
        .rejects.toMatchObject({ code: "22012" });
      expect(await state(pool)).toMatchObject({ pid: first, ...CLEAN });
      expect(await scoped.tenant(t.a.id, async (tx) => (await tx.query(
        "select current_setting('app.tenant_id') as tenant, current_user::text as role,"
        + " current_setting('statement_timeout') as timeout")).rows[0]))
        .toEqual({ tenant: t.a.id, role: "authenticated", timeout: "15s" });
      await expect(scoped.tenant(t.a.id, (tx) => tx.query(
        "create temp table zs_deferred (id int unique deferrable initially deferred); insert into zs_deferred values (1),(1)")))
        .rejects.toMatchObject({ code: "23505" });
      expect(await state(pool)).toMatchObject(CLEAN); expect(f).toEqual([]);
    }));

  it("cleans on mid-work deadline, and reports/discards abandoned sleep or manual commit", () =>
    swallow(async (pool, scoped, f) => {
      let left = 10_000, first = 0;
      const expectAborted = async (p: Promise<unknown>) => {
        const e = await p.catch((x: unknown) => x);
        expect(e).toBeInstanceOf(DatabaseUnavailable); expect((e as DatabaseUnavailable).reason).toBe("aborted"); return e;
      };
      await expectAborted(scoped.tenant(t.a.id, async (tx) => {
        first = await dirty(tx, t.b.id); left = 0; await tx.query("select 1");
      }, { remainingMs: () => left }));
      expect(f).toEqual([]); expect(await state(pool)).toMatchObject({ pid: first, ...CLEAN });
      const ctrl = new AbortController();
      const ab = await expectAborted(scoped.tenant(t.a.id, async (tx) => {
        first = await dirty(tx, t.b.id); setTimeout(() => ctrl.abort(), 100); await tx.query("select pg_sleep(1)");
      }, { signal: ctrl.signal }));
      expect(f).toEqual([ab]); expect(await pid(pool)).not.toBe(first);
      const second = await pid(pool);
      await expect(scoped.tenant(t.a.id, (tx) => tx.query("select pg_advisory_lock(4244); commit"))).rejects.toThrow(/RELEASE SAVEPOINT/);
      expect(f).toHaveLength(2); expect(await pid(pool)).not.toBe(second);
    }));
});
