import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect } from "vitest";
import { createScopedDatabase, type ScopedDatabase } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { createMemoryRateLimiter, type ChargeReceipt, type RateLimit, type RateLimiter } from "../src/public/limiter.js";
import { createPostgresRateLimiter } from "../src/public/postgres-limiter.js";
export const LIMITER_NOW = Date.parse("2026-11-08T08:00:00.000Z");
export const rule = (limit: number, windowMs = 3_600_000): RateLimit => ({ limit, windowMs });
export const sha256 = (name: string) => createHash("sha256").update(name).digest();
export const dummyKey = () => `conn-connect:${randomUUID()}`;
export const charge = (key: string, limit: number, windowMs?: number) => ({ key, rule: rule(limit, windowMs) });
export const can = async (l: RateLimiter, key: string, lim: number, win?: number) => (await l.take([charge(key, lim, win)])).ok;
export const pgLim = (d: ScopedDatabase, ms = 0, base = LIMITER_NOW) =>
  createPostgresRateLimiter(d, { now: () => new Date(base + ms) });
export function clocked(create: (clock: { now(): Date }) => RateLimiter, start = LIMITER_NOW) {
  let now = start;
  return { limiter: create({ now: () => new Date(now) }), set: (ms: number) => { now = start + ms; } };
}
export async function receiptOf(limiter: RateLimiter, charges: Parameters<RateLimiter["take"]>[0]): Promise<ChargeReceipt> {
  const taken = await limiter.takeWithReceipt!(charges);
  if (!taken.ok) throw new Error("expected accepted charge");
  return taken.receipt;
}
export const bothLimiters = (db: () => ScopedDatabase) => [
  ["in memory", (c: { now(): Date }) => createMemoryRateLimiter(c)],
  ["in Postgres", (c: { now(): Date }) => createPostgresRateLimiter(db(), c)],
] as const;
export function useLimiterDb() {
  const ctx = {} as { database: TestDatabase; fixture: TwoTenantFixture };
  const pools: Pool[] = [];
  beforeAll(async () => { ctx.database = await createTestDatabase(); ctx.fixture = await createTwoTenantFixture(ctx.database); });
  afterAll(async () => { await Promise.all(pools.map((p) => p.end())); await ctx.database?.close(); });
  const instance = (limits?: Parameters<typeof createScopedDatabase>[1]): ScopedDatabase => {
    const pool = new Pool({ connectionString: ctx.database.runtimePool.options.connectionString, max: 10 });
    pool.on("error", () => undefined); pools.push(pool);
    return createScopedDatabase(pool, limits);
  };
  const count = (sql: string, params: unknown[] = []) =>
    ctx.fixture.service(async (tx) => Number((await tx.query<{ n: string }>(sql, params)).rows[0]!.n));
  const countOf = (name: string) => ctx.fixture.service(async (tx) =>
    (await tx.query<{ count: number }>("SELECT count FROM rate_limit_buckets WHERE key=$1", [sha256(name)])).rows[0]?.count);
  const assertJwtRefused = async (calls: [string, unknown[]][], includeService = false) => {
    for (const [sql, params] of calls) {
      for (const s of ["request.jwt.claims", "request.jwt.claim.sub"])
        await expect(ctx.database.db.withoutTenant(async (tx) => {
          await tx.query("SELECT set_config($1, 'x', true)", [s]); return tx.query(sql, params);
        }), `${sql} ${s}`).rejects.toMatchObject({ code: "42501" });
      if (includeService) await expect(ctx.fixture.service((tx) => tx.query(sql, params)), sql).rejects.toMatchObject({ code: "42501" });
    }
  };
  return {
    ctx, instance, count, countOf, assertJwtRefused,
    bucketCount: () => count("SELECT count(*) AS n FROM rate_limit_buckets"),
    receiptRows: () => count("SELECT count(*) AS n FROM rate_limit_receipts"),
  };
}
