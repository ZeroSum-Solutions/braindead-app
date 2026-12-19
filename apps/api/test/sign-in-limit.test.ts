// hub-launch L9: shared Postgres sign-in admission limits across API instances.
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIGN_IN_ADMIT_PATH, SIGN_IN_DEFAULT_LIMITS } from "@zs/contracts";
import { createScopedDatabase } from "@zs/db";
import { createPostgresRateLimiter, type App } from "../src/app.js";
import { appOnDatabase, call, clock, createApiHarness, SIGN_IN_LIMITER_SECRET, type ApiHarness } from "./helpers.js";
import { shaHex } from "./setup/t11-helpers.js";

const LIMITS = { perAddress: 3, global: 1000 };
const [harnesses, pools]: [ApiHarness[], Pool[]] = [[], []];
const ownDb = async () => { const x = await createApiHarness(); harnesses.push(x); return x; };
function instance(harness: ApiHarness, secrets?: { current: string; previous?: string }): App {
  const pool = new Pool({ connectionString: harness.database.runtimePool.options.connectionString, max: 5 });
  pool.on("error", () => undefined);
  pools.push(pool);
  return appOnDatabase(createScopedDatabase(pool), { signInLimit: secrets ? { secrets } : {} });
}
let h: ApiHarness;
beforeAll(async () => { h = await ownDb(); });
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await Promise.all(harnesses.map((x) => x.close()));
});

const auth = { Authorization: `Bearer ${SIGN_IN_LIMITER_SECRET}` };
const admit = (app: App, address: string, limits = LIMITS, headers: Record<string, string> = auth) =>
  call(app, "POST", SIGN_IN_ADMIT_PATH, { headers, body: { address, ...limits } });
const seq = async (app: App, ips: string[], limits = LIMITS) => {
  const out: number[] = [];
  for (const ip of ips) out.push((await admit(app, ip, limits)).status);
  return out;
};

describe("sign-in admission (shared limiter)", () => {
  it("enforces global/per-address limits across instances and races atomically", async () => {
    const own = await ownDb();
    const [g1, g2] = [instance(own), instance(own)];
    const lim = { perAddress: 50, global: 4 };
    const gOut: number[] = [];
    for (let i = 0; i < 8; i++) gOut.push((await admit(i % 2 ? g2 : g1, `192.0.2.${100 + i}`, lim)).status);
    expect(gOut).toEqual([204, 204, 204, 204, 429, 429, 429, 429]);
    expect((await admit(g1, "192.0.2.104", { ...lim, global: 1000 })).status).toBe(204);

    const [a, b] = [instance(h), instance(h)];
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    const pOut: number[] = [];
    for (let i = 0; i < 5; i++) pOut.push((await admit(i % 2 ? b : a, ip)).status);
    expect(pOut).toEqual([204, 204, 204, 429, 429]);
    const limited = await admit(a, ip);
    expect(limited.body).toMatchObject({ error: { code: "RateLimited" } });
    expect([Number(limited.headers.get("retry-after")) > 0, limited.headers.get("cache-control")]).toEqual([true, "no-store"]);
    expect((await admit(b, "198.51.100.77")).status).toBe(204);

    const raceIp = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
    const race = await Promise.all(
      Array.from({ length: 12 }, (_, i) => admit(i % 2 ? b : a, raceIp, { perAddress: 4, global: 1000 })));
    expect([race.filter((r) => r.status === 204).length, race.filter((r) => r.status === 429).length]).toEqual([4, 8]);
  });

  it("exposes defaults without email bucket, hashes keys, buckets IPv6 /64, shares fallback bucket", async () => {
    expect(SIGN_IN_DEFAULT_LIMITS).toEqual({ perAddress: 5, global: 30 });
    const app = instance(h);
    const ip = `192.0.2.${Math.floor(Math.random() * 200) + 20}`;
    expect((await admit(app, ip)).status).toBe(204);
    const stored = (await h.fixture.service((tx) =>
      tx.query<{ key: string }>("SELECT encode(key, 'hex') AS key FROM rate_limit_buckets"))).rows.map((r) => r.key);
    expect(stored).toContain(shaHex(`sign-in-address:${ip}`));
    expect(stored).toContain(shaHex("sign-in-global"));
    expect(stored).not.toContain(shaHex(ip));
    expect((await call(app, "POST", SIGN_IN_ADMIT_PATH, {
      headers: auth, body: { scope: "email", emailHash: shaHex("a@example.com"), perEmail: 1 },
    })).status).toBe(400);
    const run = Math.floor(Math.random() * 60000).toString(16);
    expect(await seq(app, [0, 1, 2, 3].map((i) => `2001:db8:${run}:1::${i + 1}`))).toEqual([204, 204, 204, 429]);

    const own = instance(await ownDb());
    expect(await seq(own, ["direct", "not an ip", "999.1.1.1", "x".repeat(65), "9".repeat(300)])).toEqual([204, 204, 204, 429, 429]);
    expect((await admit(own, "192.0.2.77")).status).toBe(204);
  });

  it("checks credentials/body/413 with no-store, rotates secrets, 404s when off, 503s fail-closed", async () => {
    const own = await ownDb();
    const app = instance(own);
    const fresh = { address: `192.0.2.${Math.floor(Math.random() * 200) + 20}`, perAddress: 1, global: 1000 };
    const req = (body: string, type = "application/json") =>
      app.request(SIGN_IN_ADMIT_PATH, { method: "POST", headers: { ...auth, "Content-Type": type }, body });
    const checks: [{ status: number; headers: Headers }, number][] = [
      [await call(app, "POST", SIGN_IN_ADMIT_PATH, { body: fresh }), 401],
      [await call(app, "POST", SIGN_IN_ADMIT_PATH, { headers: { Authorization: `Bearer ${"x".repeat(40)}` }, body: fresh }), 401],
      [await req("{"), 400], [await req(JSON.stringify(fresh), "text/plain"), 400],
      [await req(JSON.stringify({ ...fresh, pad: "p".repeat(2000) })), 413],
    ];
    for (const bad of [{}, { address: "", perAddress: 0, global: 1 },
      { address: "a".repeat(513), perAddress: 1, global: 1 }, { ...fresh, extra: true }])
      checks.push([await call(app, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: bad }), 400]);
    for (const [res, status] of checks) expect([res.status, res.headers.get("cache-control")]).toEqual([status, "no-store"]);
    expect((await call(app, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: fresh })).status).toBe(204);
    const limited = await call(app, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: fresh });
    expect([limited.status, limited.headers.get("cache-control"), Number(limited.headers.get("retry-after")) > 0])
      .toEqual([429, "no-store", true]);

    const prev = ["sign-in", "previous", "p".repeat(32)].join("-");
    const [rot, plain, open] = [instance(own, { current: SIGN_IN_LIMITER_SECRET, previous: prev }), instance(own),
      { perAddress: 1000, global: 1000 }];
    const b = (s: string) => ({ Authorization: `Bearer ${s}` });
    for (const [a, ip, s, status] of [
      [rot, "192.0.2.31", SIGN_IN_LIMITER_SECRET, 204], [rot, "192.0.2.32", prev, 204],
      [rot, "192.0.2.33", "z".repeat(48), 401], [plain, "192.0.2.34", prev, 401], [plain, "192.0.2.35", SIGN_IN_LIMITER_SECRET, 204],
    ] as const) expect((await admit(a, ip, open, b(s))).status).toBe(status);
    expect((await call(appOnDatabase(h.database.db, {}), "POST", SIGN_IN_ADMIT_PATH,
      { headers: auth, body: { address: "192.0.2.1", ...open } })).status).toBe(404);

    const limiter = createPostgresRateLimiter(createScopedDatabase(h.database.runtimePool, { lockTimeoutMs: 200 }), clock);
    const lockedApp = appOnDatabase(h.database.db, { signInLimit: { limiter } });
    const holder = await h.database.pool.connect();
    const lockIp = `192.0.2.${Math.floor(Math.random() * 200) + 20}`;
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE rate_limit_buckets IN EXCLUSIVE MODE");
      const res = await admit(lockedApp, lockIp);
      expect(res).toMatchObject({ status: 503, body: { error: { code: "Unavailable" } } });
      expect(res.headers.get("retry-after")).toBe("1");
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect((await admit(lockedApp, lockIp)).status).toBe(204);
  });
});
