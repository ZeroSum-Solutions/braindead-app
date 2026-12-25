// The public sign-up routes (sign-up.md SU-1, SU-8, SU-9) over the real worker, a fake Auth API and the runtime role.
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SIGN_UP_COMPLETE_PATH, SIGN_UP_START_PATH, memberListSchema } from "@zs/contracts";
import { createHttpSignUpPort, createSupabaseSessionCheck, readLiveUser, type SignUpPort } from "@zs/core";
import { asService } from "@zs/db";
import { createApp, createHs256Verifier, createMemoryRateLimiter, type RateLimiter } from "../src/app.js";
import { parseServerEnv } from "../src/config.js";
import { mailboxOf, SIGN_UP_LIMITS } from "../src/public/sign-up.js";
import { createServer } from "../src/server.js";
import { signUpInternalRoutes } from "../src/sign-up/internal.js";
import { createSignUpWorker, signUpTenantKey } from "../src/sign-up/worker.js";
import { createSupabaseAuthAdmin } from "../src/supabase-auth-admin.js";
import { tenantIdForKey } from "../src/tenant-create.js";
import { api, BASE_ENV, checkBadEnv, checkMissing, expectErr } from "./api-test-kit.js";
import { FAKE_REF, FAKE_SERVICE_KEY, fakeGoTrue, type FakeUser } from "./fake-gotrue.js";
import { SIGN_IN_LIMITER_SECRET } from "./helpers.js";
import { authHdr, call, ipSeq, NOW, SECRET, shaHex, useDb } from "./setup/t11-helpers.js";

const getDb = useDb(undefined, 60_000);
const INTERNAL = ["test", "sign-up", "a".repeat(32)].join("-"), WORKER = "https://worker.sign-up.example", ANON = "anon-key";
const PREVIOUS = ["test", "previous-limiter", "p".repeat(32)].join("-");
const newEmail = () => `owner-${randomUUID().slice(0, 8)}@sign-up.example`;
const nextIp = ipSeq(), dashboard = authHdr(SIGN_IN_LIMITER_SECRET);
const sql = <T extends object>(text: string, params: unknown[] = []) =>
  asService(getDb().servicePool, async (tx) => (await tx.query<T>(text, params)).rows);

type Session = Partial<{ email: string | null; email_confirmed_at: string | null; is_anonymous: boolean; banned_until: string;
  deleted_at: string; id: string; status: number; app_metadata: Record<string, unknown> }>;
const DAY = 24 * 60 * 60_000;
let days = 0;
/** The API and the worker as two apps, joined only by the signed port and by one fake Auth API. Every stack has days of its
 *  own, because all of them count in one database; `day` puts a second instance in the same hour. */
function stack(options: { port?: Partial<SignUpPort>; day?: number; limiter?: RateLimiter } = {}) {
  const day = options.day ?? (days += 5);
  let at = new Date(NOW).getTime() + day * DAY;
  const clock = { now: () => new Date(at) }, gotrue = fakeGoTrue(), { db, servicePool } = getDb(), errors: unknown[] = [];
  const sessions = new Map<string, { userId: string; is: Session }>();
  const auth = createSupabaseAuthAdmin({ projectRef: FAKE_REF, serviceKey: FAKE_SERVICE_KEY, fetch: gotrue.fetch });
  const worker = signUpInternalRoutes({ worker: createSignUpWorker({ pool: servicePool, auth, clock }), env: "preview",
    secrets: { current: INTERNAL }, clock, onRefused: (op, why) => { errors.push(`${op}:${why}`); }, onError: (e) => { errors.push(e); } });
  const asked: string[] = [];
  const port = { ...createHttpSignUpPort({ workerUrl: WORKER, env: "preview", secrets: { current: INTERNAL }, clock,
    fetch: (async (url: string, init: RequestInit) => { asked.push(new URL(url).pathname); return worker.request(url, init); }) as never }),
  ...options.port };
  const authApi = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers), held = sessions.get(headers.get("authorization")!.slice(7));
    if (new URL(url).pathname !== "/auth/v1/user" || headers.get("apikey") !== ANON || !held)
      return Response.json({ error_code: "session_not_found" }, { status: 403 });
    const user = gotrue.users.get(held.userId) as FakeUser;
    return Response.json({ email_confirmed_at: NOW, is_anonymous: false, ...user, ...held.is }, { status: held.is.status ?? 200 });
  }) as never;
  const reports: unknown[] = [];
  const verifier = createHs256Verifier(SECRET, { clock }), supabase = { supabaseUrl: "https://auth.example", anonKey: ANON, clock, fetch: authApi };
  const app = createApp({
    verifier, sessionCheck: createSupabaseSessionCheck({ ...supabase, cacheSeconds: 0 }), clock, db, generateId: randomUUID,
    config: { allowedOrigins: [] }, onError: (e) => { errors.push(e); },
    signUp: { secrets: { current: SIGN_IN_LIMITER_SECRET, previous: PREVIOUS }, port, identity: verifier,
      readUser: (token, signal) => readLiveUser(supabase, token, signal), report: (event) => { reports.push(event); },
      ...(options.limiter ? { limiter: options.limiter } : {}) },
  });
  /** What following the emailed link gives: a session whose token repeats the user's tenant claim, if there is one. */
  const signIn = async (userId: string, is: Session = {}, claims: Record<string, unknown> = {}) => {
    const now = Math.floor(at / 1000), tenant = gotrue.claimOf(userId);
    const token = await new SignJWT({ role: "authenticated", session_id: randomUUID(),
      app_metadata: tenant === undefined ? {} : { tenant_id: tenant }, ...claims })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setSubject(userId).setAudience(String(claims.aud ?? "authenticated"))
      .setIssuedAt(now).setExpirationTime(now + 3600).setJti(randomUUID()).sign(new TextEncoder().encode(SECRET));
    sessions.set(token, { userId, is });
    return token;
  };
  const start = (email: string, address = nextIp(), headers: Record<string, string> = dashboard) =>
    call(app, "POST", SIGN_UP_START_PATH, { headers, body: { address, email } });
  const complete = (token: string) => call(app, "POST", SIGN_UP_COMPLETE_PATH, { token });
  const userOf = (email: string) => [...gotrue.users.values()].find((u) => u.email === email)?.id;
  /** The whole path of a new owner. Returns the session they have afterwards. */
  const signUp = async () => {
    const email = newEmail();
    expect((await start(email)).status).toBe(204);
    const userId = userOf(email)!;
    expect((await complete(await signIn(userId))).body).toEqual({ outcome: "created" });
    return { email, userId, tenantId: tenantIdForKey(signUpTenantKey(userId)), token: await signIn(userId) };
  };
  return { day, clock, app, gotrue, errors, reports, worker, authApi, asked, start, complete, signIn, signUp, userOf, sessions, wait: (ms: number) => { at += ms; } };
}

describe("environment (SU-1)", () => {
  const ON = {
    SIGN_UP_WORKER_URL: WORKER, SIGN_UP_ENV: "preview", SIGN_UP_INTERNAL_SECRET: INTERNAL,
  };
  const ENV = { ...BASE_ENV, SIGN_IN_LIMITER_SECRET, SESSION_CHECK: "supabase", SUPABASE_URL: "https://abcd.supabase.co", SUPABASE_ANON_KEY: ANON };
  it("is off with nothing set, and on refuses every missing or unsafe value by name", () => {
    expect([ENV, { ...ENV, SIGN_UP_WORKER_URL: "", SIGN_UP_ENV: "" }, { ...ENV, ...ON, VERCEL_ENV: "production" }]
      .map((env) => parseServerEnv(env).signUp)).toEqual([null, null, null]);
    expect(parseServerEnv({ ...ENV, ...ON, VERCEL_ENV: "preview" }).signUp).toEqual({
      workerUrl: WORKER, env: "preview", internalSecret: INTERNAL, dashboardSecrets: { current: SIGN_IN_LIMITER_SECRET },
      auth: { supabaseUrl: "https://abcd.supabase.co", anonKey: ANON },
    });
    const secrets = [INTERNAL, SIGN_IN_LIMITER_SECRET];
    checkMissing(parseServerEnv, { ...ENV, ...ON }, [...Object.keys(ON), "SIGN_IN_LIMITER_SECRET"], secrets);
    checkBadEnv(parseServerEnv, { ...ENV, ...ON }, [
      [{ SIGN_UP_ENV: "production" }, /SIGN_UP_ENV: must be preview/], [{ SIGN_UP_INTERNAL_SECRET: "short" }, "SIGN_UP_INTERNAL_SECRET"],
      [{ SIGN_UP_INTERNAL_SECRET: SIGN_IN_LIMITER_SECRET }, /must differ from the SIGN_IN_LIMITER/],
      [{ SIGN_UP_WORKER_URL: "http://worker.example" }, /SIGN_UP_WORKER_URL.*https/], [{ SIGN_UP_WORKER_URL: `${WORKER}/x` }, /origin/],
      [{ SIGN_UP_WORKER_URL: `${WORKER}/?a=1` }, /origin/], [{ SIGN_UP_WORKER_URL: `${WORKER}/#a` }, /origin/],
      [{ SIGN_UP_INTERNAL_SECRET: PREVIOUS, SIGN_IN_LIMITER_PREVIOUS_SECRET: PREVIOUS }, /must differ from the SIGN_IN_LIMITER/],
      [{ SESSION_CHECK: "local-stub" }, /SESSION_CHECK=supabase/],
    ], secrets);
  });

  it("reaches the worker and Supabase Auth with the settings of the real server", async () => {
    const s = stack(), url = new URL(getDb().url), email = newEmail(), warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    url.username = "zs_runtime";
    let workerUp = true;
    vi.stubGlobal("fetch", async (to: string, init: RequestInit) => {
      const { origin } = new URL(to);
      if (origin === WORKER) return workerUp ? s.worker.request(to, init) : new Response(null, { status: 404 });
      if (origin === "https://abcd.supabase.co") return (s.authApi as typeof fetch)(to, init);
      throw new Error(`unexpected call to ${origin}`);
    });
    const { app, pool } = await createServer(parseServerEnv({ ...ENV, ...ON, DATABASE_URL: url.href, JWT_SECRET: SECRET }), s.clock);
    onTestFinished(async () => { vi.unstubAllGlobals(); warned.mockRestore(); await pool.end(); });
    const start = () => call(app, "POST", SIGN_UP_START_PATH, { headers: dashboard, body: { address: nextIp(), email } });
    expect((await start()).status).toBe(204);
    const token = await s.signIn(s.userOf(email)!);
    expect((await call(app, "POST", SIGN_UP_COMPLETE_PATH, { token })).body).toEqual({ outcome: "created" });
    expect((await call(app, "GET", "/v1/me", { token })).status).toBe(401);
    expect(warned).not.toHaveBeenCalled();
    workerUp = false;
    expect((await start()).status).toBe(503);
    expect(warned.mock.calls).toEqual([["Sign-up worker gave no answer", { operation: "start", reason: "status" }]]);
  });

  it("has no route when off", async () => {
    const app = createApp({ verifier: createHs256Verifier(SECRET, { clock: { now: () => new Date(NOW) } }), sessionCheck: { isLive: async () => true },
      clock: { now: () => new Date(NOW) }, db: getDb().db, generateId: randomUUID, config: { allowedOrigins: [] } });
    for (const path of [SIGN_UP_START_PATH, SIGN_UP_COMPLETE_PATH])
      expect((await call(app, "POST", path, { headers: dashboard, body: {} })).status).toBe(404);
  });
});

describe("start (SU-4, SU-8, SU-9)", () => {
  it("answers a new, a known, an invited and a repeated address alike, and refuses anyone but the dashboard", async () => {
    const s = stack(), [fresh, member] = [newEmail(), newEmail()];
    s.gotrue.addUser(member, { tenant_id: randomUUID() });
    const answers = [];
    for (const email of [fresh, member, fresh, `  ${member.toUpperCase()} `]) answers.push(await s.start(email));
    // A dashboard that still holds the secret from before a rotation is let in.
    expect((await s.start(member, nextIp(), authHdr(PREVIOUS))).status).toBe(204);
    expect(answers.map((r) => [r.status, r.body, r.headers.get("cache-control")])).toEqual(Array(4).fill([204, null, "no-store"]));
    expect([s.gotrue.users.size, s.asked]).toEqual([2, Array(5).fill("/internal/sign-up/start")]);
    const body = { address: "203.0.113.9", email: newEmail() };
    const refused: [Record<string, string>, unknown, number][] = [
      [{}, body, 401], [authHdr("x".repeat(40)), body, 401], [authHdr(await s.signIn(s.userOf(fresh)!)), body, 401],
      [dashboard, {}, 400], [dashboard, { ...body, email: "nobody" }, 400], [dashboard, { ...body, tenantId: randomUUID() }, 400],
      [dashboard, { ...body, email: "\u212Aay@k.example" }, 400], [dashboard, { ...body, address: "9".repeat(3000) }, 413],
    ];
    for (const [headers, sent, status] of refused) {
      const res = await call(s.app, "POST", SIGN_UP_START_PATH, { headers, body: sent });
      expect([res.status, res.headers.get("cache-control")]).toEqual([status, "no-store"]);
    }
    expect([s.gotrue.users.size, s.asked.length, (await call(s.app, "GET", SIGN_UP_START_PATH, { headers: dashboard })).status]).toEqual([2, 5, 404]);
  });

  it("has the limits of the contract", () => {
    const HOUR = 60 * 60_000;
    expect(SIGN_UP_LIMITS).toEqual({
      email: { limit: 3, windowMs: HOUR }, address: { limit: 5, windowMs: HOUR }, global: { limit: 20, windowMs: HOUR },
      refund: { limit: 40, windowMs: HOUR }, user: { limit: 10, windowMs: DAY }, tenants: { limit: 100, windowMs: DAY },
    });
  });

  it("limits each mailbox, each client address and everyone together, across instances, before the worker is asked", async () => {
    const one = stack(), two = stack({ day: one.day }), name = `ada${randomUUID().slice(0, 6)}`;
    const mailbox = [`${name}@gmail.com`, `${name.split("").join(".")}+a@gmail.com`, `${name}+b@googlemail.com`];
    for (const [i, email] of mailbox.entries()) expect((await (i % 2 ? two : one).start(email)).status).toBe(204);
    const full = await two.start(`${name}+c@gmail.com`);
    expectErr(full, 429, "RateLimited");
    expect([Number(full.headers.get("retry-after")) > 0, full.headers.get("cache-control"), one.asked.length + two.asked.length]).toEqual([true, "no-store", 3]);
    // Each address goes to the worker as typed: only the bucket folds it.
    expect([...one.gotrue.users.values(), ...two.gotrue.users.values()].map((u) => u.email).sort()).toEqual([...mailbox].sort());
    const keys = (await sql<{ key: string }>("SELECT encode(key,'hex') AS key FROM rate_limit_buckets")).map((r) => r.key);
    expect([keys.includes(shaHex(`sign-up-email:${mailboxOf(mailbox[1]!)}`)), keys.includes(shaHex("sign-up-global"))]).toEqual([true, true]);
    two.wait(SIGN_UP_LIMITS.email.windowMs);
    expect((await two.start(mailbox[0]!)).status).toBe(204);

    const own = stack();
    const same = [];
    for (let i = 0; i <= SIGN_UP_LIMITS.address.limit; i += 1) same.push((await own.start(newEmail(), `2001:db8:7:9::${i + 1}`)).status);
    expect(same).toEqual([...Array(SIGN_UP_LIMITS.address.limit).fill(204), 429]);
    // A refused request is charged to nobody, not even to the address it named.
    const spared = newEmail(), counted = async (key: string) =>
      (await sql<{ count: number }>("SELECT count FROM rate_limit_buckets WHERE key=decode($1,'hex')", [shaHex(key)]))[0]?.count;
    expect((await own.start(spared, "2001:db8:7:9::99")).status).toBe(429);
    expect([await counted(`sign-up-email:${mailboxOf(spared)}`), await counted("sign-up-global")]).toEqual([undefined, SIGN_UP_LIMITS.address.limit]);
    expect((await own.start(newEmail(), "2001:db8:7:a::1")).status).toBe(204);
    // One shared bucket for whatever is not an IP address, so a dashboard that knows no address cannot skip the limit.
    const unknown = [];
    for (let i = 0; i <= SIGN_UP_LIMITS.address.limit; i += 1) unknown.push((await own.start(newEmail(), `not an ip ${i}`)).status);
    expect(unknown).toEqual([...Array(SIGN_UP_LIMITS.address.limit).fill(204), 429]);
    const rest = SIGN_UP_LIMITS.global.limit - 2 * SIGN_UP_LIMITS.address.limit - 1;
    for (let i = 0; i < rest; i += 1) expect((await own.start(newEmail(), `198.18.0.${i + 1}`)).status).toBe(204);
    expect([(await own.start(newEmail(), "198.18.1.1")).status, own.gotrue.users.size]).toEqual([429, SIGN_UP_LIMITS.global.limit]);
    // Buckets of its own: a full sign-up limit never closes the sign-in limiter.
    expect([await counted("sign-up-address:198.18.0.1"), await counted("sign-in-address:198.18.0.1")]).toEqual([1, undefined]);
  }, 60_000);

  it("folds only what one mailbox can hold", () => {
    expect(["a.b+c@gmail.com", "ab@googlemail.com", "a.b+c@sign-up.example", "+x@sign-up.example", "a+b+c@sign-up.example"].map(mailboxOf))
      .toEqual(["ab@gmail.com", "ab@gmail.com", "a.b@sign-up.example", "+x@sign-up.example", "a@sign-up.example"]);
  });

  it("is a bare 503 while the worker does not answer", async () => {
    const s = stack(), email = newEmail();
    s.gotrue.failAll(503);
    const res = await s.start(email);
    expectErr(res, 503, "Unavailable");
    expect([res.headers.get("retry-after"), res.headers.get("cache-control"), JSON.stringify(res.body).includes(email)]).toEqual(["1", "no-store", false]);
    s.gotrue.failAll(null);
    expect((await s.start(email)).status).toBe(204);
    // The caller learns nothing more, so the log has to name the step and the reason, and no person.
    const person = await s.signIn(s.userOf(email)!);
    s.gotrue.failAll(503);
    expect((await s.complete(person)).status).toBe(503);
    expect(s.reports).toEqual([{ operation: "start", reason: "status" }, { operation: "complete", reason: "status" }]);
  });
});

describe("a start that got no answer (SU-8)", () => {
  const { email: perEmail, global, refund } = SIGN_UP_LIMITS;
  const statuses = async (s: ReturnType<typeof stack>, times: number, email: string) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i += 1) seen.push((await s.start(email, "203.0.113.7")).status);
    return seen;
  };

  it("does not count, so people can sign up as soon as the worker is back", async () => {
    const s = stack(), email = newEmail();
    s.gotrue.failAll(503);
    expect(await statuses(s, 8, email)).toEqual(Array(8).fill(503));
    s.gotrue.failAll(null);
    expect(await statuses(s, perEmail.limit + 1, email)).toEqual([...Array(perEmail.limit).fill(204), 429]);
  });

  it("counts again past the cap, so an address the worker cannot handle never reaches it without end", async () => {
    const s = stack(), email = newEmail();
    s.gotrue.failAll(503);
    expect(await statuses(s, 1, email)).toEqual([503]);
    expect((await getDb().pool.query("UPDATE rate_limit_buckets SET count=$1 WHERE key=decode($2,'hex') AND count=1",
      [refund.limit - 1, shaHex("sign-up-refund")])).rowCount).toBe(1);
    // One more is given back, then every one counts.
    expect(await statuses(s, perEmail.limit + 2, email)).toEqual([...Array(perEmail.limit + 1).fill(503), 429]);
    expect(s.asked).toHaveLength(perEmail.limit + 2);
    s.wait(global.windowMs);
    expect(await statuses(s, 1, email)).toEqual([503]);
  });

  it("stays counted when giving back fails, and the caller still hears of the outage", async () => {
    for (const broken of [{ refund: async () => { throw new Error("down"); } }, { refund: undefined }, { takeWithReceipt: undefined }]) {
      const limiter = { ...createMemoryRateLimiter({ now: () => new Date(NOW) }), ...broken } as RateLimiter;
      const s = stack({ limiter }), email = newEmail();
      s.gotrue.failAll(503);
      expect(await statuses(s, perEmail.limit + 1, email)).toEqual([...Array(perEmail.limit).fill(503), 429]);
      expect(s.reports).toHaveLength(perEmail.limit);
    }
  });
});

describe("complete (SU-5, SU-8, SU-9)", () => {
  it("makes the person the owner of a new tenant, once, and their next session works", async () => {
    const s = stack(), { userId, tenantId, token, email } = await s.signUp();
    expect((await call(s.app, "GET", "/v1/me?include=profile", { token })).body)
      .toMatchObject({ tenantId, userId, role: "owner", businessName: "My business", email });
    expect((await call(s.app, "GET", "/v1/business", { token })).body).toMatchObject({ displayName: "My business", timeZone: null, revision: 1 });
    expect(await sql("SELECT free_tier FROM tenant_plans WHERE tenant_id=$1", [tenantId])).toEqual([{ free_tier: true }]);
    // The old token still has no claim. The live user has one, so the answer needs neither the worker nor a limit.
    const before = s.asked.length, buckets = await sql("SELECT encode(key,'hex') AS key, count FROM rate_limit_buckets ORDER BY key");
    for (const again of [token, await s.signIn(userId, {}, { app_metadata: {} })]) {
      const res = await s.complete(again);
      expect([res.status, res.body, res.headers.get("cache-control")]).toEqual([200, { outcome: "exists" }, "no-store"]);
    }
    expect([s.asked.length, await sql("SELECT encode(key,'hex') AS key, count FROM rate_limit_buckets ORDER BY key")]).toEqual([before, buckets]);
    expect([s.errors, s.reports]).toEqual([[], []]);
  });

  it("takes the person from the live session only, and refuses every session that is not one", async () => {
    const s = stack(), email = newEmail(), userId = s.gotrue.addUser(email), other = s.gotrue.addUser(newEmail());
    const dead = await s.signIn(userId); s.sessions.delete(dead);
    const tokens: [string, string][] = [
      ["ended", dead], ["another user", await s.signIn(userId, { id: other })], ["anonymous", await s.signIn(userId, { is_anonymous: true })],
      ["unconfirmed", await s.signIn(userId, { email_confirmed_at: null })], ["banned", await s.signIn(userId, { banned_until: "2999-01-01T00:00:00Z" })],
      ["deleted", await s.signIn(userId, { deleted_at: NOW })], ["no session", await s.signIn(userId, {}, { session_id: undefined })],
      ["another audience", await s.signIn(userId, {}, { aud: "other" })], ["service role", await s.signIn(userId, {}, { role: "service_role" })], ["anon role", await s.signIn(userId, {}, { role: "anon" })],
      ["not a token", "nope"], ["the dashboard's secret", SIGN_IN_LIMITER_SECRET],
    ];
    for (const [label, token] of tokens) {
      const res = await s.complete(token);
      expect([res.status, res.headers.get("www-authenticate"), res.headers.get("cache-control")], label).toEqual([401, "Bearer", "no-store"]);
    }
    expectErr(await s.complete(await s.signIn(userId, { email: null })), 400, "ValidationFailed");
    expectErr(await s.complete(await s.signIn(userId, { status: 500 })), 503, "Unavailable");
    expect([(await call(s.app, "POST", SIGN_UP_COMPLETE_PATH)).status, s.asked, await sql("SELECT 1 FROM tenants WHERE tenant_id=ANY($1)",
      [[userId, other].map((id) => tenantIdForKey(signUpTenantKey(id)))])]).toEqual([401, [], []]);
    // A body names nobody: the token's user is the one who gets the tenant. An empty claim is no claim.
    const good = await call(s.app, "POST", SIGN_UP_COMPLETE_PATH, { token: await s.signIn(userId, { app_metadata: { tenant_id: null } }), body: { userId: other, email: "x@y.example" } });
    expect([good.body, s.gotrue.claimOf(other), s.gotrue.claimOf(userId)])
      .toEqual([{ outcome: "created" }, undefined, tenantIdForKey(signUpTenantKey(userId))]);
  });

  it("takes an answer of Supabase Auth that it cannot read for an outage, not for a refusal", async () => {
    const s = stack(), userId = s.gotrue.addUser(newEmail());
    const odd = [{ email: 5 }, { email_confirmed_at: 1 }, { is_anonymous: "false" }, { app_metadata: ["t"] }, { id: 7 }] as unknown as Session[];
    for (const is of odd) {
      const res = await s.complete(await s.signIn(userId, is));
      expectErr(res, 503, "Unavailable");
      expect(res.headers.get("www-authenticate"), JSON.stringify(is)).toBeNull();
    }
    expect(s.asked).toEqual([]);
  });

  it("never says that a claim which is no tenant ID is a tenant, and writes nothing over it", async () => {
    for (const claim of ["", "acme", 5]) {
      const s = stack(), userId = s.gotrue.addUser(newEmail(), { tenant_id: claim });
      expectErr(await s.complete(await s.signIn(userId)), 503, "Unavailable");
      expect([s.gotrue.claimOf(userId), await sql("SELECT 1 FROM tenants WHERE tenant_id=$1", [tenantIdForKey(signUpTenantKey(userId))])]).toEqual([claim, []]);
      expect(s.errors.map(String), String(claim)).toEqual([expect.stringMatching(claim === 5 ? /find_user/ : /failed at unusable_claim$/)]);
    }
  });

  it("limits each person and everyone together, for people with no tenant yet", async () => {
    let made = 0;
    const s = stack({ port: { complete: async () => { made += 1; return { outcome: "email_in_use" }; } } });
    const userId = s.gotrue.addUser(newEmail()), token = await s.signIn(userId);
    const statuses = [];
    for (let i = 0; i <= SIGN_UP_LIMITS.user.limit; i += 1) statuses.push((await s.complete(token)).status);
    expect([statuses, made]).toEqual([[...Array(SIGN_UP_LIMITS.user.limit).fill(200), 429], SIGN_UP_LIMITS.user.limit]);
    // The refused request above cost nobody else anything.
    expect((await getDb().pool.query("UPDATE rate_limit_buckets SET count=$1 WHERE key=decode($2,'hex') AND count=$3",
      [SIGN_UP_LIMITS.tenants.limit - 1, shaHex("sign-up-tenants"), SIGN_UP_LIMITS.user.limit])).rowCount).toBe(1);
    const people = await Promise.all([1, 2].map(async () => s.signIn(s.gotrue.addUser(newEmail()))));
    expect((await s.complete(people[0]!)).status).toBe(200);
    const full = await s.complete(people[1]!);
    expectErr(full, 429, "RateLimited");
    expect([Number(full.headers.get("retry-after")) > 60 * 60, made]).toEqual([true, SIGN_UP_LIMITS.user.limit + 1]);
    s.wait(DAY);
    expect((await s.complete(await s.signIn(userId))).status).toBe(200);
  });
});

describe("tenant isolation over HTTP under the runtime role", () => {
  it("opens no other route to a session without a tenant, and keeps two signed-up tenants apart", async () => {
    const s = stack(), nobody = await s.signIn(s.gotrue.addUser(newEmail()));
    for (const path of ["/v1/me", "/v1/members", "/v1/business", "/v1/crm/contacts"])
      expectErr(await call(s.app, "GET", path, { token: nobody }), 401, "Unauthorized");
    const [a, b] = [await s.signUp(), await s.signUp()], [as, bs] = [api(s.app, a.token), api(s.app, b.token)];
    const contact = async (who: typeof as) =>
      ((await who.post("/v1/crm/contacts", { displayName: "Ada", email: "ada@sign-up.example" })).body as { result: { contact: { id: string } } }).result.contact.id;
    const [aContact, bContact] = [await contact(as), await contact(bs)];
    expect(((await as.get("/v1/crm/contacts")).body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([aContact]);
    expectErr(await as.get(`/v1/crm/contacts/${bContact}`), 404, "NotFound");
    const [aMembers, bMembers] = await Promise.all([as, bs].map(async (who) => memberListSchema.parse((await who.get("/v1/members")).body).items));
    expect([aMembers!.map((m) => m.email), bMembers!.map((m) => m.email)]).toEqual([[a.email], [b.email]]);
    expectErr(await as.post(`/v1/members/${bMembers![0]!.id}/role`, { role: "staff" }), 403, "Forbidden");
    expect((await as.put("/v1/business", { expectedRevision: 1, changes: { displayName: "Rowe Studio" } })).status).toBe(200);
    expect((await bs.get("/v1/business")).body).toMatchObject({ displayName: "My business", revision: 1 });
    // A token that names the other tenant is still not a member of it.
    const crossed = await s.signIn(a.userId, {}, { app_metadata: { tenant_id: b.tenantId } });
    expect([(await call(s.app, "GET", "/v1/me", { token: crossed })).status, (await call(s.app, "GET", "/v1/business", { token: crossed })).status])
      .toEqual([403, 403]);
    expect(memberListSchema.parse((await bs.get("/v1/members")).body).items).toEqual(bMembers);
  });
});
