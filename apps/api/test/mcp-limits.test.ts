// hub-access.md H-7, H-8: shared Postgres /mcp rate limits across two API instances/pools.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { apiErrorBodySchema } from "@zs/contracts";
import { createScopedDatabase, type ScopedDatabase } from "@zs/db";
import { createApiHarness, NOW, type ApiHarness } from "./helpers.js";
import {
  flipSecret, interceptDb, mcpPost, mintAutomationToken, PATIENT, patientApp, patientDb, revokeToken, rpcMsg, usageOfToken,
} from "./mcp-shared.js";
const MINUTE = 60_000, DATABASE_TEST_MS = 180_000;
let h: ApiHarness, first: ApiHarness["app"], second: ApiHarness["app"], clockMs = Date.parse(NOW);
const clock = { now: () => new Date(clockMs) }, pools: Pool[] = [];
const makeApp = (db: ScopedDatabase) => patientApp(db, clock, { usageWriteTimeoutMs: 600_000 });
const ping = (app: ApiHarness["app"], secret: string) => mcpPost(app, secret, rpcMsg("ping"));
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
  first = makeApp(patientDb(h)); second = makeApp(createScopedDatabase(pool, PATIENT));
}, DATABASE_TEST_MS);
afterEach(() => { clockMs = Date.parse(NOW); });
afterAll(async () => { await Promise.all(pools.map((p) => p.end())); await h?.close(); });

describe("rate limits across two API instances and quota before token/body (H-5, H-7, H-8)", () => {
  it("refuses 121st/min (Retry-After 1..60), isolates tokens, reopens, and refuses 2,001st/hr", async () => {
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
    expect([(await ping(second, secret)).status, (await usageOfToken(h, h.a, token.id)).totals])
      .toEqual([200, { requests: 124, reads: 0, proposals: 0, refusals: 3 }]);
    clockMs = Date.parse(NOW);
    const hr = await mint();
    for (let b = 0; b < 20; b++) { await sendGroups([first, second], hr.secret, 100, b * 100); clockMs += MINUTE + 1000; }
    for (const app of [second, first]) {
      const r = await ping(app, hr.secret), wait = Number(r.headers.get("retry-after"));
      expect(r.status).toBe(429); expect(wait).toBeGreaterThan(2000); expect(wait).toBeLessThanOrEqual(3600);
    }
    expect((await usageOfToken(h, h.a, hr.token.id)).totals).toEqual({ requests: 2002, reads: 0, proposals: 0, refusals: 2 });
  }, DATABASE_TEST_MS);
  it("answers 429 over bad body/session/revoked without reading token row, and charges valid-tag bad body only", async () => {
    const bucket = async (name: string) => (await h.database.pool.query<{ count: number }>(
      "SELECT count FROM rate_limit_buckets WHERE key = sha256(convert_to($1,'UTF8'))", [name])).rows[0]?.count;
    const keys = (tid: string) => ({ m: `mcp-minute:${h.a.tenantId}:${tid}`, h: `mcp-hour:${h.a.tenantId}:${tid}` });
    const { secret, token } = await mint(), reads: string[] = [];
    const app = makeApp(interceptDb(patientDb(h), (tx, sql, p) => {
      if (/\bautomation_tokens\b/.test(sql)) reads.push(sql); return tx.query(sql as never, p as never);
    }));
    await sendGroups([app], secret, 120);
    const k = keys(token.id);
    expect([await bucket(k.m), await bucket(k.h), (await revokeToken(h, h.a, token.id)).status]).toEqual([120, 120, 200]);
    reads.length = 0;
    const ok = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const replies = await Promise.all([
      mcpPost(app, secret, ok), mcpPost(app, secret, ok, { "Mcp-Session-Id": randomUUID() }),
      mcpPost(app, secret, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])), mcpPost(app, secret, "{not json"),
    ]);
    expect(replies.map((r) => r.status)).toEqual([429, 429, 429, 429]);
    for (const r of replies) expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const t2 = await mint(), k2 = keys(t2.token.id);
    expect([reads, await bucket(k.m), await bucket(k.h),
      (await mcpPost(h.app, t2.secret, JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]))).status, await bucket(k2.m),
      (await ping(h.app, flipSecret(t2.secret))).status, await bucket(k2.m)]).toEqual([[], 120, 120, 400, 1, 401, 1]);
  }, DATABASE_TEST_MS);
});
