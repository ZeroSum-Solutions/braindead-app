import { createServer, connect, type Socket } from "node:net";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { checkDatabase, createRuntimePool, summarizePoolError } from "../src/pool.js";
import { cancelClientConfig, createScopedDatabase, DatabaseUnavailable, type ScopedDatabase } from "../src/scoped.js";
import { runtimeUrl, useTwoTenantDb, withClient, withPool } from "./helpers.js";

const t = useTwoTenantDb();
type PoolCfg = Partial<Parameters<typeof createRuntimePool>[0]>;
type ScopedCfg = Parameters<typeof createScopedDatabase>[1];
const makePool = (o: PoolCfg = {}) => createRuntimePool({ connectionString: runtimeUrl(t.db), max: 1, onError: () => undefined, ...o });
const runPool = <R>(o: PoolCfg, work: (p: Pool, db: ScopedDatabase) => Promise<R>, so?: ScopedCfg) => {
  const p = makePool(o); return withPool(p, () => work(p, createScopedDatabase(p, so)), true);
};
const qa = (db: ScopedDatabase, sql: string, opts?: Parameters<ScopedDatabase["tenant"]>[2]) =>
  db.tenant(t.a.id, (tx) => tx.query(sql), opts);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timed = async (work: () => Promise<unknown>) => {
  const s = performance.now(), out = await work().then(() => null, (e: unknown) => e); return { ms: performance.now() - s, out };
};
const expectDown = (out: unknown, reason?: string) => {
  expect(out).toBeInstanceOf(DatabaseUnavailable); if (reason) expect((out as DatabaseUnavailable).reason).toBe(reason);
};
async function withProxy(work: (px: { url: string; stall: () => void; accepted: () => number }) => Promise<void>) {
  const sockets = new Set<Socket>(); let stalled = false, accepted = 0; const target = new URL(t.db.url);
  const srv = createServer((c) => {
    accepted += 1; const up = connect(Number(target.port || 5432), target.hostname);
    for (const s of [c, up]) { sockets.add(s); s.on("error", () => undefined); s.on("close", () => { c.destroy(); up.destroy(); }); }
    c.on("data", (d) => up.write(d)); up.on("data", (d) => { if (!stalled) c.write(d); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const u = new URL(runtimeUrl(t.db)); u.hostname = "127.0.0.1"; u.port = String((srv.address() as { port: number }).port);
  try { await work({ url: u.href, stall: () => { stalled = true; }, accepted: () => accepted }); }
  finally { for (const s of sockets) s.destroy(); await new Promise((r) => srv.close(r)); }
}
const pq = <T extends object = Record<string, unknown>>(sql: string, p?: unknown[]) => t.db.pool.query<T>(sql, p);
const lockWaiters = async () => (await pq<{ n: number }>(
  "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND usename='zs_runtime' AND wait_event_type='Lock'",
)).rows[0]?.n;
const expectLockAbort = (so: ScopedCfg, reason?: string, midWaiters?: number) =>
  runPool({}, (_p, db) => withClient(t.db.pool, async (holder) => {
    try {
      await holder.query("BEGIN; LOCK TABLE booking_resources IN ACCESS EXCLUSIVE MODE");
      const ctrl = new AbortController(); setTimeout(() => ctrl.abort(), 200);
      const { ms, out } = await timed(() => qa(db, "SELECT count(*) FROM booking_resources", { signal: ctrl.signal }));
      expectDown(out, reason); expect(ms).toBeLessThan(1000);
      if (midWaiters !== undefined) { await sleep(300); expect(await lockWaiters()).toBe(midWaiters); }
      await expect.poll(lockWaiters, { timeout: midWaiters !== undefined ? 2000 : 1500, interval: 50 }).toBe(0);
      await holder.query("ROLLBACK"); await expect(qa(db, "SELECT 1")).resolves.toBeDefined();
    } finally { await holder.query("ROLLBACK").catch(() => undefined); }
  }), so);

describe("runtime pool bounds and readiness", () => {
  it("times out on saturated pool, refuses busy waiters, and bounds idle/burst waiting", async () => {
    const ok1 = (db: ScopedDatabase) => expect(qa(db, "SELECT 1")).resolves.toBeDefined();
    await runPool({ connectionTimeoutMs: 200 }, (pool, db) => withClient(pool, async () => {
      const { ms, out } = await timed(() => qa(db, "SELECT 1"));
      expectDown(out, "connect"); expect(ms).toBeLessThan(1000); expect(pool.waitingCount).toBe(0);
    }));
    await runPool({ connectionTimeoutMs: 2000 }, async (pool, db) => {
      const held = await pool.connect(), q = qa(db, "SELECT 1"), { ms, out } = await timed(() => qa(db, "SELECT 1"));
      expectDown(out, "busy"); expect(ms).toBeLessThan(100); held.release(); await expect(q).resolves.toBeDefined();
    }, { maxWaiting: 1 });
    await runPool({}, async (pool, db) => {
      await ok1(db); expect(pool.idleCount).toBe(1); await ok1(db);
      const held = await pool.connect(); expectDown(await qa(db, "SELECT 1").catch((e: unknown) => e), "busy"); held.release();
    }, { maxWaiting: 0 });
    await runPool({ max: 2 }, async (pool, db) => {
      const burst = async () => (await Promise.allSettled(Array.from({ length: 10 }, () => qa(db, "SELECT pg_sleep(0.02)"))))
        .filter((r) => r.status === "rejected" && r.reason instanceof DatabaseUnavailable && r.reason.reason === "busy").length;
      expect(await burst()).toBe(5); expect(pool.idleCount).toBe(2); expect(await burst()).toBe(5);
    }, { maxWaiting: 3 });
  });

  it("aborts mid-transaction or queued checkout, cancels at remainingMs, keeps plain 57014", async () => {
    await runPool({}, async (pool, db) => {
      const ctrl = new AbortController(), stmts: string[] = [];
      expectDown(await db.tenant(t.a.id, async (tx) => {
        await tx.query("SELECT 1"); stmts.push("first"); ctrl.abort(); await tx.query("SELECT 2"); stmts.push("second");
      }, { signal: ctrl.signal }).catch((e: unknown) => e));
      expect(stmts).toEqual(["first"]); await expect(qa(db, "SELECT 1")).resolves.toBeDefined();
      const held = await pool.connect(), late = new AbortController(), w = qa(db, "SELECT 1", { signal: late.signal });
      late.abort(); expectDown(await w.catch((e: unknown) => e));
      held.release(); await sleep(50); expect([pool.idleCount, pool.waitingCount]).toEqual([1, 0]);
      const dl = await timed(() => qa(db, "SELECT pg_sleep(10)", { remainingMs: () => 300 }));
      expectDown(dl.out, "aborted"); expect(dl.ms).toBeLessThan(2000); await expect(qa(db, "SELECT 1")).resolves.toBeDefined();
      expect((await pq("SELECT count(*)::int AS n FROM pg_stat_activity"
        + " WHERE usename='zs_runtime' AND query LIKE 'SELECT pg_sleep%' AND state='active'")).rows[0]?.n).toBe(0);
    });
    await runPool({}, async (_p, db) => {
      const err = await qa(db, "SELECT pg_sleep(5)", { remainingMs: () => 10_000 }).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(DatabaseUnavailable); expect(err).toMatchObject({ code: "57014" });
    }, { statementTimeoutMs: 100 });
  });

  it("survives backend termination mid-statement and between statements without uncaught errors", async () => {
    const lost = { name: "DatabaseUnavailable", reason: "connect", cause: { message: expect.stringMatching(/terminat/) } };
    const failures: unknown[] = [];
    const check = (fn: (db: ScopedDatabase) => Promise<unknown>, so?: ScopedCfg) =>
      runPool({ connectionTimeoutMs: 2000 }, async (_p, db) => {
        await expect(fn(db)).rejects.toMatchObject(lost); expect((await qa(db, "SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      }, so);
    await check(async (db) => {
      const running = qa(db, "SELECT pg_sleep(5)"); let pid: number | undefined;
      // The lost connection can reject this before the terminate below answers; "return running" still checks the error.
      running.catch(() => undefined);
      for (let i = 0; i < 100 && pid === undefined; i++) {
        pid = (await pq<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND query LIKE 'SELECT pg_sleep(5)%' LIMIT 1")).rows[0]?.pid;
        if (pid === undefined) await sleep(20);
      }
      await pq("SELECT pg_terminate_backend($1)", [pid]); return running;
    });
    await check((db) => db.tenant(t.a.id, async (tx) => {
      const pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await pq("SELECT pg_terminate_backend($1)", [pid]); await sleep(200); return tx.query("SELECT 1");
    }), { onResetFailure: (e) => failures.push(e) });
    expect(failures).toEqual([]);
  });

  it("summarizes/rate-limits pool errors, checks readiness, and frees hung probe connections", async () => {
    const err = Object.assign(new Error("connect failed for postgres://zs_runtime:hunter2@db.example:5432/app"), { code: "ECONNREFUSED" });
    expect(summarizePoolError(err)).toEqual({ code: "ECONNREFUSED", message: "connect failed for [database-url]" });
    const reports: string[] = []; let now = 0;
    await withPool(makePool({ onError: (s) => reports.push(s.message), maxErrorReportsPerMinute: 2, now: () => now }), async (p) => {
      for (let i = 0; i < 5; i += 1) p.emit("error", new Error(`e${i}`));
      expect(reports).toEqual(["e0", "e1"]); now = 60_000; p.emit("error", new Error("e5"));
      expect(reports).toEqual(["e0", "e1", "3 more pool errors not shown", "e5"]);
    });
    const p = makePool(); expect(await checkDatabase(p)).toBe(true); await p.end(); expect(await checkDatabase(p)).toBe(false);
    await withProxy((px) => runPool({ connectionString: px.url, connectionTimeoutMs: 2000 }, async (pool) => {
      expect(await checkDatabase(pool, 200)).toBe(true); px.stall();
      expect(await Promise.all([0, 1, 2].map(() => checkDatabase(pool, 200)))).toEqual([false, false, false]);
      await sleep(300); expect([pool.waitingCount, pool.totalCount]).toEqual([0, 0]);
    }));
  });
});

describe("abandoning a statement at the deadline (W3) and transaction setup", () => {
  it("closes stalled connections, handles backend vs default cancel modes, and re-reads deadline per statement", async () => {
    await withProxy((px) => runPool({ connectionString: px.url, connectionTimeoutMs: 2000 }, async (pool, db) => {
      const ctrl = new AbortController();
      const { ms, out } = await timed(() => db.tenant(t.a.id, async (tx) => {
        await tx.query("SELECT 1"); px.stall(); setTimeout(() => ctrl.abort(), 200); await tx.query("SELECT 2");
      }, { signal: ctrl.signal }));
      expectDown(out, "aborted"); expect(ms).toBeLessThan(1000); expect([pool.totalCount, pool.waitingCount]).toEqual([0, 0]);
    }));
    await expectLockAbort({ cancel: "backend" });
    await expectLockAbort({ lockTimeoutMs: 1200 }, "aborted", 1);
    await runPool({}, async (_p, db) => {
      const dl = performance.now() + 400;
      const { ms, out } = await timed(() => db.tenant(t.a.id, async (tx) => {
        await tx.query("SELECT pg_sleep(0.25)"); await tx.query("SELECT pg_sleep(0.25)");
      }, { remainingMs: () => dl - performance.now() }));
      expectDown(out); expect(ms).toBeLessThan(700); await expect(qa(db, "SELECT 1")).resolves.toBeDefined();
    });
  });

  it("caps cancel connections at two, preserves password, and sets up transactions in seven round trips", async () => {
    for (const password of ["not-a-real-password", () => "not-a-real-password"]) {
      const pool = new Pool({ connectionString: runtimeUrl(t.db), password });
      expect({ ...pool.options }.password).toBeUndefined();
      expect(cancelClientConfig(pool)).toMatchObject({ password, connectionString: runtimeUrl(t.db), application_name: "zs-cancel" });
    }
    await withProxy((px) => runPool({ connectionString: px.url, max: 10, connectionTimeoutMs: 2000 }, async (_p, db) => {
      const ctrl = new AbortController(); let started = 0, allStarted!: () => void;
      const ready = new Promise<void>((r) => { allStarted = r; });
      const outcomes = Promise.all(Array.from({ length: 10 }, () => db.tenant(t.a.id, async (tx) => {
        await tx.query("SELECT 1"); if ((started += 1) === 10) allStarted(); await ready; await tx.query("SELECT 2");
      }, { signal: ctrl.signal }).catch((e: unknown) => e)));
      await ready; expect(px.accepted()).toBe(10); px.stall(); await sleep(100); ctrl.abort();
      expect((await outcomes).every((e) => e instanceof DatabaseUnavailable)).toBe(true);
      await expect.poll(px.accepted, { timeout: 1000, interval: 20 }).toBe(12);
      await sleep(300); expect(px.accepted()).toBe(12);
    }, { cancel: "backend" }));
    await runPool({}, async (pool, db) => {
      const sent: string[] = [];
      pool.on("connect", (c) => {
        const q = c.query.bind(c) as (...args: unknown[]) => unknown;
        (c as { query: unknown }).query = (...args: unknown[]) => {
          sent.push(String(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text)); return q(...args);
        };
      });
      expect((await qa(db, "SELECT current_user AS role, current_setting('app.tenant_id') AS tenant, current_setting('lock_timeout')"
        + " AS lock, current_setting('statement_timeout') AS statement, current_setting('transaction_isolation') AS isolation")).rows[0])
        .toEqual({ role: "authenticated", tenant: t.a.id, lock: "1234ms", statement: "5678ms", isolation: "read committed" });
      expect([sent.length, sent[2], sent[5]]).toEqual([7, "SAVEPOINT zs_work", "COMMIT"]);
      expect(sent[4]).toMatch(/^SET CONSTRAINTS ALL IMMEDIATE; RELEASE SAVEPOINT zs_work; CLOSE ALL;/);
      await expect(createScopedDatabase(t.db.pool).tenant(t.a.id, () => Promise.resolve("ran"))).rejects.toThrow("unprivileged LOGIN");
      expect(await withClient(pool, async (c) => (await c.query("SELECT current_user AS role,"
        + " current_setting('app.tenant_id', true) AS tenant, current_setting('lock_timeout') AS lock")).rows[0]))
        .toEqual({ role: "zs_runtime", tenant: "", lock: "0" });
    }, { lockTimeoutMs: 1234, statementTimeoutMs: 5678 });
  });
});
