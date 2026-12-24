import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIGN_IN_ADMIT_PATH, SIGN_IN_DEFAULT_LIMITS } from "@zs/contracts";
import { createScopedDatabase } from "@zs/db";
import { createPostgresRateLimiter, type App } from "../src/app.js";
import { SIGN_IN_LIMITER_SECRET } from "./helpers.js";
import { appOnDatabase, authHdr, call, clock, createApiHarness, oc, shaHex, type ApiHarness } from "./setup/t11-helpers.js";

const [LIMITS, auth] = [{ perAddress: 3, global: 1000 }, authHdr(SIGN_IN_LIMITER_SECRET)];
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
afterAll(async () => { await Promise.all(pools.map((p) => p.end())); await Promise.all(harnesses.map((x) => x.close())); });

const admit = (app: App, address: string, limits = LIMITS, headers: Record<string, string> = auth) =>
  call(app, "POST", SIGN_IN_ADMIT_PATH, { headers, body: { address, ...limits } });
const seq = async (app: App, ips: string[], limits = LIMITS) => {
  const out: number[] = [];
  for (const ip of ips) out.push((await admit(app, ip, limits)).status);
  return out;
};

describe("sign-in admission (shared limiter, L9)", () => {
  it("enforces global/per-address limits across instances and races atomically", async () => {
    const [own, a, b] = [await ownDb(), instance(h), instance(h)];
    const [g1, g2, lim] = [instance(own), instance(own), { perAddress: 50, global: 4 }];
    const [gOut, pOut, ip] = [[] as number[], [] as number[], `203.0.113.${Math.floor(Math.random() * 200) + 1}`];
    for (let i = 0; i < 8; i++) gOut.push((await admit(i % 2 ? g2 : g1, `192.0.2.${100 + i}`, lim)).status);
    for (let i = 0; i < 5; i++) pOut.push((await admit(i % 2 ? b : a, ip)).status);
    const limited = await admit(a, ip);
    const raceIp = `198.18.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`;
    const race = await Promise.all(Array.from({ length: 12 }, (_, i) => admit(i % 2 ? b : a, raceIp, { perAddress: 4, global: 1000 })));
    expect([gOut, (await admit(g1, "192.0.2.104", { ...lim, global: 1000 })).status, pOut, limited.body,
      Number(limited.headers.get("retry-after")) > 0, limited.headers.get("cache-control"),
      (await admit(b, "198.51.100.77")).status, race.filter((r) => r.status === 204).length, race.filter((r) => r.status === 429).length])
      .toEqual([[204, 204, 204, 204, 429, 429, 429, 429], 204, [204, 204, 204, 429, 429],
        oc({ error: oc({ code: "RateLimited" }) }), true, "no-store", 204, 4, 8]);
  }, 30_000);

  it("checks defaults, hashed keys, IPv6 /64, fallback bucket, auth/body/413/rotation/404, fail-closed 503", async () => {
    const [app, ip, run] = [instance(h), `192.0.2.${Math.floor(Math.random() * 200) + 20}`, Math.floor(Math.random() * 60000).toString(16)];
    expect((await admit(app, ip)).status).toBe(204);
    const stored = (await h.fixture.service((tx) => tx.query<{ key: string }>("SELECT encode(key, 'hex') AS key FROM rate_limit_buckets")))
      .rows.map((r) => r.key);
    const own = await ownDb();
    const ownApp = instance(own);
    expect([SIGN_IN_DEFAULT_LIMITS, stored.includes(shaHex(`sign-in-address:${ip}`)), stored.includes(shaHex("sign-in-global")),
      stored.includes(shaHex(ip)), (await call(app, "POST", SIGN_IN_ADMIT_PATH,
        { headers: auth, body: { scope: "email", emailHash: shaHex("a@example.com"), perEmail: 1 } })).status,
      await seq(app, [0, 1, 2, 3].map((i) => `2001:db8:${run}:1::${i + 1}`)),
      await seq(ownApp, ["direct", "not an ip", "999.1.1.1", "x".repeat(65), "9".repeat(300)]),
      (await admit(ownApp, "192.0.2.77")).status])
      .toEqual([{ perAddress: 5, global: 30 }, true, true, false, 400, [204, 204, 204, 429], [204, 204, 204, 429, 429], 204]);

    // One admission is allowed, so this must be an address that ownApp has not admitted yet.
    const fresh = { address: "198.51.100.20", perAddress: 1, global: 1000 };
    const req = (body: string, type = "application/json") =>
      ownApp.request(SIGN_IN_ADMIT_PATH, { method: "POST", headers: { ...auth, "Content-Type": type }, body });
    const checks: [{ status: number; headers: Headers }, number][] = [
      [await call(ownApp, "POST", SIGN_IN_ADMIT_PATH, { body: fresh }), 401],
      [await call(ownApp, "POST", SIGN_IN_ADMIT_PATH, { headers: authHdr("x".repeat(40)), body: fresh }), 401],
      [await req("{"), 400], [await req(JSON.stringify(fresh), "text/plain"), 400],
      [await req(JSON.stringify({ ...fresh, pad: "p".repeat(2000) })), 413],
    ];
    for (const bad of [{}, { address: "", perAddress: 0, global: 1 },
      { address: "a".repeat(513), perAddress: 1, global: 1 }, { ...fresh, extra: true }])
      checks.push([await call(ownApp, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: bad }), 400]);
    for (const [res, status] of checks) expect([res.status, res.headers.get("cache-control")]).toEqual([status, "no-store"]);
    expect((await call(ownApp, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: fresh })).status).toBe(204);
    const limited = await call(ownApp, "POST", SIGN_IN_ADMIT_PATH, { headers: auth, body: fresh });
    expect([limited.status, limited.headers.get("cache-control"), Number(limited.headers.get("retry-after")) > 0])
      .toEqual([429, "no-store", true]);

    const prev = ["sign-in", "previous", "p".repeat(32)].join("-");
    const [rot, plain, open] = [instance(own, { current: SIGN_IN_LIMITER_SECRET, previous: prev }), instance(own),
      { perAddress: 1000, global: 1000 }];
    for (const [a, aIp, s, status] of [[rot, "192.0.2.31", SIGN_IN_LIMITER_SECRET, 204], [rot, "192.0.2.32", prev, 204],
      [rot, "192.0.2.33", "z".repeat(48), 401], [plain, "192.0.2.34", prev, 401],
      [plain, "192.0.2.35", SIGN_IN_LIMITER_SECRET, 204]] as const)
      expect((await admit(a, aIp, open, authHdr(s))).status).toBe(status);
    expect((await call(appOnDatabase(h.database.db, {}), "POST", SIGN_IN_ADMIT_PATH,
      { headers: auth, body: { address: "192.0.2.1", ...open } })).status).toBe(404);

    const limiter = createPostgresRateLimiter(createScopedDatabase(h.database.runtimePool, { lockTimeoutMs: 200 }), clock);
    const [lockedApp, holder, lockIp] = [appOnDatabase(h.database.db, { signInLimit: { limiter } }), await h.database.pool.connect(),
      `192.0.2.${Math.floor(Math.random() * 200) + 20}`];
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE rate_limit_buckets IN EXCLUSIVE MODE");
      const res = await admit(lockedApp, lockIp);
      expect([res.status, res.body, res.headers.get("retry-after")])
        .toEqual([503, oc({ error: oc({ code: "Unavailable" }) }), "1"]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect((await admit(lockedApp, lockIp)).status).toBe(204);
  }, 30_000);
});
