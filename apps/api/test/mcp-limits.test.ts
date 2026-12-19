// hub-access.md H-7, H-8: shared Postgres /mcp rate limits across two API instances/pools.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { apiErrorBodySchema } from "@zs/contracts";
import { createScopedDatabase, type ScopedDatabase } from "@zs/db";
import { appOnDatabase, call, createApiHarness, NOW, type ApiHarness } from "./helpers.js";
import { flipSecret, interceptDb, mcpPost, mintAutomationToken, PATIENT, usageOfToken } from "./mcp-shared.js";

const MINUTE = 60_000, DATABASE_TEST_MS = 180_000;
let h: ApiHarness, first: ApiHarness["app"], second: ApiHarness["app"], clockMs = Date.parse(NOW), id = 0;
const clock = { now: () => new Date(clockMs) }, pools: Pool[] = [];
const patientApp = (db: ScopedDatabase) => appOnDatabase(db, { clock, requestTimeoutMs: 600_000, usageWriteTimeoutMs: 600_000 });
const ping = (app: ApiHarness["app"], secret: string) => mcpPost(app, secret, { jsonrpc: "2.0", id: ++id, method: "ping" });
const mint = () => mintAutomationToken(h, h.a, ["business:read"], { name: "Busy agent" });
const sendGroups = async (apps: ApiHarness["app"][], secret: string, total: number, start = 0) => {
  for (let sent = 0; sent < total; sent += 20) {
    const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => ping(apps[(start + sent + i) % apps.length]!, secret)));
    expect(replies.filter((r) => r.status !== 200)).toEqual([]);
  }
};

beforeAll(async () => {
  h = await createApiHarness({ clock, activepieces: {} });
  const pool = new Pool({ connectionString: h.database.runtimePool.options.connectionString, max: 4 });
  pool.on("error", () => undefined); pools.push(pool);
  first = patientApp(createScopedDatabase(h.database.runtimePool, PATIENT));
  second = patientApp(createScopedDatabase(pool, PATIENT));
}, DATABASE_TEST_MS);
afterEach(() => { clockMs = Date.parse(NOW); });
afterAll(async () => { await Promise.all(pools.map((p) => p.end())); await h?.close(); });

describe("rate limits across two API instances (H-7)", () => {
  it("refuses 121st request/minute with 429 and Retry-After 1..60, isolates tokens, and reopens", async () => {
    const { secret, token } = await mint();
    await sendGroups([first, second], secret, 120);
    for (const app of [first, second, first]) {
      const r = await ping(app, secret), wait = Number(r.headers.get("retry-after"));
      expect([r.status, apiErrorBodySchema.parse(await r.json()).error.code, r.headers.get("cache-control")])
        .toEqual([429, "RateLimited", "no-store"]);
      expect(wait).toBeGreaterThanOrEqual(1); expect(wait).toBeLessThanOrEqual(60);
    }
    expect((await ping(second, (await mint()).secret)).status).toBe(200);
    clockMs += MINUTE + 1000;
    expect((await ping(second, secret)).status).toBe(200);
    expect((await usageOfToken(h, h.a, token.id)).totals).toEqual({ requests: 124, reads: 0, proposals: 0, refusals: 3 });
  }, DATABASE_TEST_MS);

  it("refuses 2,001st request/hour with Retry-After naming the hour", async () => {
    const { secret, token } = await mint();
    for (let batch = 0; batch < 20; batch++) {
      await sendGroups([first, second], secret, 100, batch * 100); clockMs += MINUTE + 1000;
    }
    for (const app of [second, first]) {
      const r = await ping(app, secret), wait = Number(r.headers.get("retry-after"));
      expect(r.status).toBe(429); expect(wait).toBeGreaterThan(2000); expect(wait).toBeLessThanOrEqual(3600);
    }
    expect((await usageOfToken(h, h.a, token.id)).totals).toEqual({ requests: 2002, reads: 0, proposals: 0, refusals: 2 });
  }, DATABASE_TEST_MS);
});

describe("quota before token row and body (H-5, H-7)", () => {
  const bucket = async (name: string) => (await h.database.pool.query<{ count: number }>(
    "SELECT count FROM rate_limit_buckets WHERE key = sha256(convert_to($1,'UTF8'))", [name])).rows[0]?.count;
  const keys = (tid: string) => ({ m: `mcp-minute:${h.a.tenantId}:${tid}`, h: `mcp-hour:${h.a.tenantId}:${tid}` });

  it("answers 429 over bad body/session/revoked without reading token row, and charges valid-tag bad body only", async () => {
    const { secret, token } = await mint(), reads: string[] = [];
    const app = patientApp(interceptDb(createScopedDatabase(h.database.runtimePool, PATIENT), (tx, sql, params) => {
      if (/\bautomation_tokens\b/.test(sql)) reads.push(sql);
      return tx.query(sql as never, params as never);
    }));
    await sendGroups([app], secret, 120);
    const k = keys(token.id);
    expect([await bucket(k.m), await bucket(k.h)]).toEqual([120, 120]);
    const rev = await call(h.app, "POST", `/v1/integrations/activepieces/tokens/${token.id}/revoke`,
      { token: h.a.token, key: randomUUID(), body: {} });
    expect(rev.status).toBe(200);
    reads.length = 0;
    const ok = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const replies = await Promise.all([
      mcpPost(app, secret, ok), mcpPost(app, secret, ok, { "Mcp-Session-Id": randomUUID() }),
      mcpPost(app, secret, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])), mcpPost(app, secret, "{not json"),
    ]);
    expect(replies.map((r) => r.status)).toEqual([429, 429, 429, 429]);
    for (const r of replies) expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect([reads, await bucket(k.m), await bucket(k.h)]).toEqual([[], 120, 120]);

    const t2 = await mint(), k2 = keys(t2.token.id);
    expect((await mcpPost(h.app, t2.secret, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]))).status).toBe(400);
    expect(await bucket(k2.m)).toBe(1);
    expect((await ping(h.app, flipSecret(t2.secret))).status).toBe(401);
    expect(await bucket(k2.m)).toBe(1);
  }, DATABASE_TEST_MS);
});
