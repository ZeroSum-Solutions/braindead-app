// Connections C-4: charge receipt and refund (in-memory and shared Postgres).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ScopedDatabase } from "@zs/db";
import { createMemoryRateLimiter, MAX_MEMORY_RECEIPTS, type RateLimiter } from "../src/public/limiter.js";
import { createPostgresRateLimiter } from "../src/public/postgres-limiter.js";
import { charge, clocked, dummyKey, LIMITER_NOW, receiptOf, sha256, useLimiterDb } from "./limiter-shared.js";

const db = useLimiterDb();
const can = async (l: RateLimiter, key: string, lim: number, win?: number) => (await l.take([charge(key, lim, win)])).ok;

describe.each([
  ["in memory", (c: { now(): Date }) => createMemoryRateLimiter(c)],
  ["in Postgres", (c: { now(): Date }) => createPostgresRateLimiter(db.ctx.database.db, c)],
] as const)("charge receipt and refund %s", (_, create) => {
  it("refunds once in its window, ignores ended windows, splits live/expired, and rejects atomically", async () => {
    const k = dummyKey(), { limiter, set } = clocked(create);
    const rs = await Promise.all([0, 1, 2].map(() => receiptOf(limiter, [charge(k, 3)])));
    expect(await can(limiter, k, 3)).toBe(false);
    expect([await limiter.refund!(rs[1]!), await limiter.refund!(rs[1]!), await limiter.refund!(rs[1]!)]).toEqual([1, 0, 0]);
    expect([await can(limiter, k, 3), await can(limiter, k, 3)]).toEqual([true, false]);

    const ek = dummyKey(), old = await receiptOf(limiter, [charge(ek, 2, 1000)]);
    set(2000); await receiptOf(limiter, [charge(ek, 2, 1000)]);
    expect([await limiter.refund!(old), await can(limiter, ek, 2, 1000), await can(limiter, ek, 2, 1000)]).toEqual([0, true, false]);
    const lone = await receiptOf(limiter, [charge(dummyKey(), 2, 1000)]);
    set(5000); expect(await limiter.refund!(lone)).toBe(0);

    const run = randomUUID(), q = `conn-quick:${run}`, s = `conn-slow:${run}`;
    const pair = await receiptOf(limiter, [charge(q, 1, 1000), charge(s, 1, 100_000)]);
    set(6500); await receiptOf(limiter, [charge(q, 1, 1000)]);
    expect([await limiter.refund!(pair), await can(limiter, s, 1, 100_000), await can(limiter, q, 1, 1000)]).toEqual([1, true, false]);

    const a = `conn-a:${run}`, b = `conn-b:${run}`;
    await receiptOf(limiter, [charge(a, 1)]);
    expect((await limiter.takeWithReceipt!([charge(a, 1), charge(b, 5)])).ok).toBe(false);
    expect([await can(limiter, b, 1), await limiter.refund!({ id: randomUUID() }), await limiter.refund!({ id: "nope" })])
      .toEqual([true, 0, 0]);
  });
});

describe("memory limiter bounds", () => {
  it("evicts oldest, sweeps expired, resets empty windows, and respects abort", async () => {
    const m = clocked((c) => createMemoryRateLimiter(c));
    const first = await receiptOf(m.limiter, [charge("k:first", 1_000_000)]);
    for (let i = 0; i < MAX_MEMORY_RECEIPTS; i++) await receiptOf(m.limiter, [charge(`k:${i}`, 10)]);
    expect([await m.limiter.refund!(first), await m.limiter.refund!(await receiptOf(m.limiter, [charge("k:last", 10)]))]).toEqual([0, 1]);

    const s = clocked((c) => createMemoryRateLimiter(c)), old = await receiptOf(s.limiter, [charge("k:old", 5, 1_000)]);
    s.set(2_000); await receiptOf(s.limiter, [charge("k:new", 5)]);
    expect(await s.limiter.refund!(old)).toBe(0);

    const z = clocked((c) => createMemoryRateLimiter(c)), r = await receiptOf(z.limiter, [charge("k:zero", 1, 10_000)]);
    z.set(6_000); expect([await z.limiter.refund!(r), await can(z.limiter, "k:zero", 1, 10_000)]).toEqual([1, true]);
    z.set(12_000); expect(await can(z.limiter, "k:zero", 1, 10_000)).toBe(false);

    const ab = clocked((c) => createMemoryRateLimiter(c)), live = await receiptOf(ab.limiter, [charge("k:abort", 2)]);
    const signal = AbortSignal.abort();
    await expect(ab.limiter.take([charge("k:abort", 2)], { signal })).rejects.toThrow();
    await expect(ab.limiter.takeWithReceipt!([charge("k:abort", 2)], { signal })).rejects.toThrow();
    await expect(ab.limiter.refund!(live, { signal })).rejects.toThrow();
    expect([await can(ab.limiter, "k:abort", 2), await can(ab.limiter, "k:abort", 2), await ab.limiter.refund!(live)])
      .toEqual([true, false, 1]);
  });
});

describe("shared Postgres receipts", () => {
  const limOn = (d: ScopedDatabase, off = 0) => createPostgresRateLimiter(d, { now: () => new Date(LIMITER_NOW + off) });

  it("persists hashes, clamps at zero, sweeps expired, stays exact under concurrency, and refunds once", async () => {
    const key = dummyKey(), before = await db.receiptRows(), l = limOn(db.ctx.database.db);
    await l.take([charge(key, 5)]); expect(await db.receiptRows()).toBe(before);
    const receipt = await receiptOf(l, [charge(key, 5)]);
    const row = await db.ctx.fixture.service(async (tx) =>
      (await tx.query<{ charges: { key: string; windowStart: string }[] }>(
        "SELECT charges FROM rate_limit_receipts WHERE id=$1", [receipt.id])).rows[0]);
    expect(row?.charges.map((c) => ({ key: c.key, windowStart: new Date(c.windowStart).getTime() })))
      .toEqual([{ key: sha256(key).toString("hex"), windowStart: LIMITER_NOW }]);
    await l.refund!(receipt);
    expect([await db.countOf(key), await db.receiptRows()]).toEqual([1, before]);

    const zk = dummyKey(), zr = await receiptOf(l, [charge(zk, 5)]);
    await db.ctx.database.pool.query("UPDATE rate_limit_buckets SET count = 0 WHERE key = $1", [sha256(zk)]);
    expect([await l.refund!(zr), await db.countOf(zk)]).toEqual([0, 0]);
    const stale = await receiptOf(l, [charge(dummyKey(), 5, 1000)]);
    await receiptOf(limOn(db.ctx.database.db, 10_000), [charge(dummyKey(), 5, 1000)]);
    expect(await db.count("SELECT count(*) AS n FROM rate_limit_receipts WHERE id=$1", [stale.id])).toBe(0);

    const ck = dummyKey(), takers = [db.instance(), db.instance(), db.ctx.database.db].map((d) => limOn(d));
    const held = await Promise.all(Array.from({ length: 4 }, () => receiptOf(takers[0]!, [charge(ck, 6)])));
    const res = await Promise.all([
      ...held.map((r, i) => takers[i % 3]!.refund!(r)),
      ...Array.from({ length: 12 }, (_, i) => takers[i % 3]!.take([charge(ck, 6)])),
    ]);
    const granted = (res.slice(4) as { ok: boolean }[]).filter((x) => x.ok).length;
    expect(res.slice(0, 4)).toEqual([1, 1, 1, 1]);
    expect(await db.countOf(ck)).toBe(granted);
    expect(granted).toBeGreaterThanOrEqual(2); expect(granted).toBeLessThanOrEqual(6);

    const rk = dummyKey(); await receiptOf(takers[0]!, [charge(rk, 10)]);
    const target = await receiptOf(takers[0]!, [charge(rk, 10)]);
    const gave = await Promise.all(Array.from({ length: 9 }, (_, i) => takers[i % 3]!.refund!(target)));
    expect([gave.reduce((a, b) => a + b, 0), await db.countOf(rk)]).toEqual([1, 1]);
  });

  it("denies runtime direct access, JWT claims, service_role and malformed charges", async () => {
    for (const stmt of [
      "SELECT * FROM rate_limit_receipts",
      "INSERT INTO rate_limit_receipts (id,charges,expires_at) VALUES (gen_random_uuid(),'[]',now())",
      "DELETE FROM rate_limit_receipts",
    ]) await expect(db.ctx.database.db.withoutTenant((tx) => tx.query(stmt)), stmt).rejects.toMatchObject({ code: "42501" });
    for (const fn of ["rate_limit_receipt_take(timestamptz,jsonb)", "rate_limit_refund(timestamptz,uuid)"]) {
      const def = await db.ctx.fixture.service(async (tx) => (await tx.query<{ owner: string; definer: boolean; path: string[] }>(
        "SELECT proowner::regrole::text AS owner, prosecdef AS definer, proconfig AS path FROM pg_proc WHERE oid=$1::regprocedure",
        [`public.${fn}`])).rows[0]);
      expect(def).toEqual({ owner: "zs_rate_limiter", definer: true, path: ["search_path=pg_catalog, pg_temp"] });
    }
    const iso = new Date(LIMITER_NOW).toISOString();
    await db.assertJwtRefused([
      ["SELECT public.rate_limit_receipt_take($1, $2::jsonb)", [iso, JSON.stringify([{ key: "b".repeat(64), limit: 1, windowMs: 1000 }])]],
      ["SELECT public.rate_limit_refund($1, $2::uuid)", [iso, randomUUID()]],
    ], true);
    await expect(db.ctx.database.db.withoutTenant((tx) =>
      tx.query("SELECT public.rate_limit_receipt_take($1, $2::jsonb)", [iso, "[]"]))).rejects.toMatchObject({ code: "22023" });
  });
});
