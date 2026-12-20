import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it, onTestFinished } from "vitest";
import { createScopedDatabase, DatabaseUnavailable, type ScopedDatabase } from "@zs/db";
import { bothLimiters, charge, pgLim, rule, sha256, useLimiterDb } from "./limiter-shared.js";
const db = useLimiterDb(), NOW = Date.parse("2026-10-19T08:00:00.000Z");
const limOn = (d: ScopedDatabase, ms = 0) => pgLim(d, ms, NOW);

describe.each(bothLimiters(() => db.ctx.database.db))("rate limiter %s (public-intake.md P-10)", (_, create) => {
  it("charges every bucket or none, rounds Retry-After up, and reopens after window", async () => {
    const run = randomUUID(), k = (n: string) => `${run}:${n}`;
    let now = NOW;
    const lim = create({ now: () => new Date(now) });
    expect(await lim.take([charge(k("a"), 1, 1000), charge(k("t"), 5, 10_000)])).toEqual({ ok: true });
    now += 400;
    expect(await lim.take([charge(k("a"), 1, 1000), charge(k("t"), 5, 10_000)])).toEqual({ ok: false, retryAfterSeconds: 1 });
    for (let i = 0; i < 4; i++) expect((await lim.take([charge(k(`b${i}`), 1, 1000), charge(k("t"), 5, 10_000)])).ok).toBe(true);
    expect(await lim.take([charge(k("c"), 1, 1000), charge(k("t"), 5, 10_000)])).toEqual({ ok: false, retryAfterSeconds: 10 });
    expect((await lim.take([charge(k("c"), 1, 1000)])).ok).toBe(true);
    now += 600; expect((await lim.take([charge(k("a"), 1, 1000)])).ok).toBe(true);
    now += 1; expect(await lim.take([charge(k("a"), 1, 1000)])).toEqual({ ok: false, retryAfterSeconds: 1 });
    now = NOW + 10_000; expect((await lim.take([charge(k("t"), 5, 10_000)])).ok).toBe(true);
  });
});

describe("shared Postgres limiter", () => {
  it("counts across instances, enforces concurrency & deadlock-free ordering, isolates tenants, hashes IPs", async () => {
    const key = `address-write:${randomUUID()}`, l1 = limOn(db.instance()), l2 = limOn(db.instance(), 1000);
    const out = [];
    for (let i = 0; i < 6; i++) out.push((await (i % 2 ? l2 : l1).take([charge(key, 4, 600_000)])).ok);
    expect(out).toEqual([true, true, true, true, false, false]);
    expect(await l2.take([charge(key, 4, 600_000)])).toEqual({ ok: false, retryAfterSeconds: 599 });
    const ck = `tenant-write:${randomUUID()}`, tri = [db.instance(), db.instance(), db.ctx.database.db].map((d) => limOn(d));
    const cap = await Promise.all(Array.from({ length: 45 }, (_, i) => tri[i % 3]!.take([charge(ck, 7, 600_000)])));
    expect(cap.filter((r) => r.ok)).toHaveLength(7);
    const run = randomUUID(), tenant = `tenant-write:${run}`, pair = [limOn(db.instance()), limOn(db.instance())];
    const ord = (i: number) => {
      const b = [charge(`address-write:${run}:${i}`, 1, 600_000), charge(tenant, 10, 600_000)];
      return i % 2 ? b.reverse() : b;
    };
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => pair[i % 2]!.take(ord(i))));
    const ok = res.flatMap((r, i) => (r.ok ? [i] : []));
    expect(ok).toHaveLength(10);
    for (const i of res.flatMap((r, i) => (r.ok ? [] : [i])))
      expect((await pair[0]!.take([charge(`address-write:${run}:${i}`, 1, 600_000)])).ok).toBe(true);
    for (const i of ok) expect((await pair[0]!.take([charge(`address-write:${run}:${i}`, 1, 600_000)])).ok).toBe(false);
    const l = limOn(db.ctx.database.db), spend = (id: string) => l.take([charge(`tenant-write:${id}`, 2)]);
    expect([(await spend(db.ctx.fixture.a.tenantId)).ok, (await spend(db.ctx.fixture.a.tenantId)).ok,
      (await spend(db.ctx.fixture.a.tenantId)).ok, (await spend(db.ctx.fixture.b.tenantId)).ok]).toEqual([true, true, false, true]);
    const addr = `198.51.100.${Math.floor(Math.random() * 200) + 1}:${randomUUID()}`;
    await l.take([charge(`address-read:${addr}`, 5, 600_000)]);
    expect(await db.ctx.fixture.service(async (tx) => (await tx.query(
      "SELECT count FROM rate_limit_buckets WHERE key=$1", [sha256(`address-read:${addr}`)])).rows)).toEqual([{ count: 1 }]);
  });
  it("denies direct runtime access and Supabase JWT callers", async () => {
    for (const stmt of [
      "SELECT * FROM rate_limit_buckets", "UPDATE rate_limit_buckets SET count=0", "DELETE FROM rate_limit_buckets",
      "INSERT INTO rate_limit_buckets (key,window_start,expires_at,count) VALUES (sha256('x'),now(),now(),0)",
    ]) {
      await expect(db.ctx.fixture.a.run((tx) => tx.query(stmt)), stmt).rejects.toMatchObject({ code: "42501" });
      await expect(db.ctx.database.db.withoutTenant((tx) => tx.query(stmt)), stmt).rejects.toMatchObject({ code: "42501" });
    }
    const def = await db.ctx.fixture.service(async (tx) => (await tx.query(
      "SELECT proowner::regrole::text AS owner, prosecdef AS definer FROM pg_proc "
      + "WHERE oid='public.rate_limit_take(timestamptz,jsonb)'::regprocedure")).rows[0]);
    expect(def).toEqual({ owner: "zs_rate_limiter", definer: true });
    const login = `zs_test_auth_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await db.ctx.database.pool.query(`CREATE ROLE ${login} LOGIN NOINHERIT; GRANT authenticated, service_role TO ${login}`);
    const url = new URL(db.ctx.database.url); url.username = login;
    const authPool = new Pool({ connectionString: url.href, max: 1 }), sql = "SELECT public.rate_limit_take($1, $2::jsonb)";
    const params = [new Date(NOW + 1e12).toISOString(), JSON.stringify([{ key: "b".repeat(64), limit: 1, windowMs: 1000 }])];
    try {
      for (const claims of ['{"sub":"00000000-0000-0000-0000-000000000001","role":"authenticated"}', ""]) {
        const c = await authPool.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT set_config('role','authenticated',true), set_config('request.jwt.claims',$1,true)", [claims]);
          await expect(c.query(sql, params), claims || "no claims").rejects.toMatchObject({ code: "42501" });
        } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
      }
    } finally { await authPool.end(); await db.ctx.database.pool.query(`DROP ROLE ${login}`); }
    await db.assertJwtRefused([[sql, params]]);
    expect((await limOn(db.ctx.database.db).take([charge(`refused:${randomUUID()}`, 1, 600_000)])).ok).toBe(true);
  });
  it("handles lock timeout 55P03, backend termination, deadline, malformed charges, and bounded sweep", async () => {
    const holder = await db.ctx.database.pool.connect();
    let held = true, ended = false;
    const rel = async () => { if (!held) return; held = false; await holder.query("ROLLBACK").catch(() => undefined); holder.release(); };
    onTestFinished(rel); onTestFinished(() => { ended = true; });
    try {
      await holder.query("BEGIN"); await holder.query("LOCK TABLE rate_limit_buckets IN EXCLUSIVE MODE");
      const imp = limOn(createScopedDatabase(db.ctx.database.runtimePool, { lockTimeoutMs: 200 }));
      await expect(imp.take([charge(randomUUID(), 1, 600_000)], { remainingMs: () => 600_000 }))
        .rejects.toMatchObject({ name: "DatabaseUnavailable", reason: "busy", cause: { code: "55P03" } });
      const waiting = limOn(db.instance({ lockTimeoutMs: 600_000, statementTimeoutMs: 600_000 })).take([charge(randomUUID(), 1, 600_000)]);
      waiting.catch(() => undefined);
      let pid: number | undefined;
      while (pid === undefined) {
        if (ended) throw new Error("ended while waiting");
        pid = (await db.ctx.database.pool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' "
          + "AND query LIKE '%rate_limit%' LIMIT 1")).rows[0]?.pid;
        if (pid === undefined) await new Promise((r) => setTimeout(r, 20));
      }
      await db.ctx.database.pool.query("SELECT pg_terminate_backend($1)", [pid]);
      await expect(waiting).rejects.toMatchObject({ name: "DatabaseUnavailable", reason: "connect" });
    } finally { await rel(); }
    const rt = db.instance();
    const drop: ScopedDatabase = {
      ...rt, withoutTenant: (w, o) => rt.withoutTenant(async (tx) => {
        const pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        await db.ctx.database.pool.query("SELECT pg_terminate_backend($1)", [pid]);
        await new Promise((r) => setTimeout(r, 200)); return w(tx);
      }, o),
    };
    await expect(limOn(drop).take([charge(randomUUID(), 1, 600_000)]))
      .rejects.toMatchObject({ name: "DatabaseUnavailable", reason: "connect" });
    const l = limOn(db.ctx.database.db);
    await expect(l.take([charge(randomUUID(), 1)], { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(DatabaseUnavailable);
    await expect(l.take([charge(randomUUID(), 1)], { remainingMs: () => 0 })).rejects.toBeInstanceOf(DatabaseUnavailable);
    const k = "a".repeat(64);
    for (const c of [
      [], {}, Array.from({ length: 9 }, (_, i) => ({ key: String(i).repeat(64), limit: 1, windowMs: 1000 })),
      [{ key: "A".repeat(64), limit: 1, windowMs: 1000 }], [{ key: "a".repeat(63), limit: 1, windowMs: 1000 }],
      [{ key: k, limit: 0, windowMs: 1000 }], [{ key: k, limit: 1.5, windowMs: 1000 }], [{ key: k, limit: "1", windowMs: 1000 }],
      [{ key: k, limit: 1e20, windowMs: 1000 }], [{ key: k, limit: 1, windowMs: 86_400_001 }],
      [{ key: k, limit: 1, windowMs: 1000 }, { key: k, limit: 2, windowMs: 1000 }],
    ]) await expect(db.ctx.database.db.withoutTenant((tx) =>
      tx.query("SELECT public.rate_limit_take($1,$2::jsonb)", [new Date(NOW).toISOString(), JSON.stringify(c)])))
      .rejects.toMatchObject({ code: "22023" });
    const later = Date.parse("2026-10-21T00:00:00.000Z"), filler = pgLim(db.ctx.database.db, 0, later);
    for (let i = 0; i < 40; i++) await filler.take([charge(`sweep:${i}`, 1, 1000), charge(`sweep:${i}:b`, 1, 1000)]);
    const before = await db.bucketCount(); expect(before).toBeGreaterThanOrEqual(80);
    const sw = pgLim(db.ctx.database.db, 2000, later), sk = `sweep:${randomUUID()}`;
    let prev = before, takes = 0;
    while (prev > 1) {
      expect((await sw.take([{ key: sk, rule: rule(1000, 60_000) }])).ok).toBe(true);
      const cur = await db.bucketCount();
      expect(cur).toBeGreaterThanOrEqual(Math.max(1, prev - 32)); expect(cur).toBeLessThan(prev + 1);
      expect(++takes).toBeLessThanOrEqual(Math.ceil(before / 32) + 1); prev = cur;
    }
    expect(await db.bucketCount()).toBe(1);
  }, 60_000);
});
