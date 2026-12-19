// connections.md C-4, C-5: dashboard binds managed-tier connect flows to the starting browser.
import { describe, expect, it } from "vitest";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import {
  cancelPendingConnection, completeManagedConnect, confirmManagedConnect, managedConnectStatus,
  readPendingConnection, startManagedConnect,
} from "../src/lib/server/connections-connect";
import { ATTEMPT_COOKIE, BROWSER_COOKIE, GRANT_COOKIE } from "../src/lib/server/connections-cookies";
import { signOut } from "../src/lib/server/sign-in";
import { AUTH_COOKIE } from "../src/lib/server/supabase";
import {
  apiErr, ckAttrs, ckCleared, cookieHeader, expectLanding, noCookies, redirectTo, sentBody, sentHeaders, sha256, signedInOwner,
} from "./dashboard-kit";
import { API_URL, createLiveHarness, Jar, ORIGIN, sameOrigin, setCookies, signInThroughLink, type LiveHarness } from "./helpers/live";

const AUTH_URL = "https://connect.composio.test/link/lk_1", SHOP = "halden-rowe.myshopify.com", KEY = "k".repeat(43);
const ATT = `zca1.${"a".repeat(100)}.${"t".repeat(43)}`, GRANT = `zcg1.${"g".repeat(120)}.${"t".repeat(43)}`;
const OTHER = `zcg1.${"h".repeat(120)}.${"t".repeat(43)}`, ID = "6f1d2b6e-8a4b-4c1e-9d55-0d6c1f2a3b4c";
const CPATH = /; Path=\/api\/connections(;|$)/, ALL = [BROWSER_COOKIE, ATTEMPT_COOKIE, GRANT_COOKIE] as const;
const BOTH = { [GRANT_COOKIE]: GRANT, [ATTEMPT_COOKIE]: ATT };
const PENDING = { grantId: sha256(GRANT), toolkit: "shopify", shopDomain: SHOP, accountLabel: "Halden Rowe",
  expiresAt: "2026-11-06T12:10:00.000Z", tokensWithAccess: 2 };
type ApiFn = LiveHarness["api"];
const run = async <T>(h: Pick<LiveHarness, "api">, api: ApiFn, fn: () => Promise<T>) => { h.api = api; return fn(); };
const err = (s: number, c: string, hdr?: Record<string, string>): ApiFn => async () => apiErr(s, c, hdr);
const boom: ApiFn = async () => { throw new Error("down"); };
const okStart: ApiFn = async () => Response.json({ authorizeUrl: AUTH_URL }, { headers: { "x-zs-connect-attempt": ATT } });
const req = (p: string, method: string, jar: Jar | null, body?: unknown, extra: Record<string, string> = {},
  h: Record<string, string> = {}) => new Request(`${ORIGIN}${p}`, {
  method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  headers: {
    ...(jar ? { Cookie: cookieHeader(jar, extra) } : {}),
    ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...h,
  },
});
const sReq = (jar: Jar | null, body: unknown, extra: Record<string, string> = {}, h: Record<string, string> = {}) =>
  req("/api/connections/shopify/connect", "POST", jar, body, extra, { "Idempotency-Key": "k-1", Origin: ORIGIN, ...h });
const cbReq = (q: string, c: string | null = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}`) =>
  new Request(`${ORIGIN}/api/connections/callback${q}`, { headers: c === null ? {} : { Cookie: c } });
const stReq = (jar: Jar, h: Record<string, string> = {}, raw = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}`) =>
  req("/api/connections/callback/status", "GET", jar, undefined,
    Object.fromEntries(raw.split("; ").filter(Boolean).map((p) => p.split("=") as [string, string])), { ...sameOrigin(), ...h });
const pReq = (jar: Jar, m = "GET", h: Record<string, string> = {}, extra: Record<string, string> = BOTH) =>
  req("/api/connections/pending", m, jar, undefined, extra, { ...sameOrigin(), ...h });
const cReq = (jar: Jar, body: unknown, extra: Record<string, string> = BOTH, h: Record<string, string> = {}) =>
  req("/api/connections/confirm", "POST", jar, body, extra, { "Idempotency-Key": "c-1", ...sameOrigin(), ...h });
const dropAuth = (res: Response) => {
  expect(res.status).toBe(401); ckCleared(res, CPATH, ...ALL);
  expect([...setCookies(res).keys()].some((n) => n.startsWith(AUTH_COOKIE))).toBe(true);
};
const okJson = (v: unknown): ApiFn => async () => Response.json(v);
const ckVal = (res: Response, name: string) => setCookies(res).get(name)?.value;

describe("starting a connection", () => {
  it("sets httpOnly Lax cookies, clears stale grant, hashes key, and isolates browsers", async () => {
    const { harness: h, jar } = await signedInOwner();
    const res = await run(h, okStart,
      () => startManagedConnect(sReq(jar, { shopDomain: SHOP, browserBinding: "spoof" }), h.setup, "shopify"));
    expect([res.status, await res.json(), res.headers.get("cache-control")]).toEqual([200, { authorizeUrl: AUTH_URL }, "no-store"]);
    for (const n of [BROWSER_COOKIE, ATTEMPT_COOKIE]) {
      expect(ckAttrs(res, n, CPATH, /; Max-Age=600(;|$)/, /; HttpOnly/, /; SameSite=Lax/)).not.toMatch(/; Secure/);
    }
    const key = ckVal(res, BROWSER_COOKIE)!;
    expect([ckVal(res, ATTEMPT_COOKIE), /^[A-Za-z0-9_-]{43}$/.test(key)]).toEqual([ATT, true]);
    ckCleared(res, CPATH, GRANT_COOKIE);
    const s = h.apiCalls.at(-1)!;
    expect([s.url, sentHeaders(s).get("idempotency-key"), sentBody(s)])
      .toEqual([`${API_URL}/v1/connections/shopify/connect`, "k-1", { shopDomain: SHOP, browserBinding: sha256(key) }]);
    expect(JSON.stringify(s.init)).not.toContain(key);
    jar.apply(res);
    expect(ckVal(await startManagedConnect(sReq(jar, { shopDomain: SHOP }), h.setup, "shopify"), BROWSER_COOKIE)).toBe(key);
    expect(sentBody(h.apiCalls.at(-1)!).browserBinding).toBe(sha256(key));
    expect(ckVal(await startManagedConnect(sReq(await signInThroughLink(h), { shopDomain: SHOP }), h.setup, "shopify"), BROWSER_COOKIE))
      .not.toBe(key);
  });

  it("replaces malformed key, marks Secure over https, skips cookies on refusals/bad 200/errors, and guards input", async () => {
    const { harness: h, jar } = await signedInOwner();
    const go = () => startManagedConnect(sReq(jar, { shopDomain: SHOP }), h.setup, "shopify");
    h.api = okStart;
    const fresh = ckVal(await startManagedConnect(sReq(jar, { shopDomain: SHOP }, { [BROWSER_COOKIE]: "short" }), h.setup, "shopify"),
      BROWSER_COOKIE)!;
    expect([/^[A-Za-z0-9_-]{43}$/.test(fresh), sentBody(h.apiCalls.at(-1)!).browserBinding]).toEqual([true, sha256(fresh)]);
    const https = { ok: true as const, config: { ...h.config, trustProxy: true } };
    const sec = await startManagedConnect(sReq(jar, { shopDomain: SHOP }, {}, { "X-Forwarded-Proto": "https" }), https, "shopify");
    for (const n of [BROWSER_COOKIE, ATTEMPT_COOKIE]) ckAttrs(sec, n, /; Secure/);
    for (const [s, c] of [[400, "ValidationFailed"], [403, "Forbidden"], [404, "NotFound"],
      [409, "Conflict"], [503, "Internal"]] as const) {
      const r = await run(h, err(s, c), go); expect(r.status).toBe(s); noCookies(r, ...ALL);
    }
    const lim = await run(h, err(429, "RateLimited", { "Retry-After": "120" }), go);
    expect([lim.status, lim.headers.get("retry-after"), setCookies(lim).size]).toEqual([429, "120", 0]);
    for (const [att, url] of [[null, AUTH_URL], ["zca1.short", AUTH_URL], [ATT, "http://insecure.test/x"],
      [ATT, "javascript:alert(1)"]] as const) {
      const odd = await run(h,
        async () => Response.json({ authorizeUrl: url }, { headers: att ? { "x-zs-connect-attempt": att } : {} }), go);
      expect(odd.status, `${att}:${url}`).toBe(502); noCookies(odd, ATTEMPT_COOKIE);
    }
    const down = await run(h, boom, go); expect(down.status).toBe(502); noCookies(down, ATTEMPT_COOKIE);
    h.apiCalls.length = 0; h.api = okStart;
    const bad: Array<[string, Request, Parameters<typeof startManagedConnect>[1], string, number]> = [
      ...["[]", "null", "\"x\"", "{"].map((b): [string, Request, typeof h.setup, string, number] =>
        [b, sReq(jar, b), h.setup, "shopify", 400]),
      ["form", sReq(jar, "shopDomain=x", {}, { "Content-Type": "application/x-www-form-urlencoded" }), h.setup, "shopify", 400],
      ["cross", sReq(jar, { shopDomain: SHOP }, {}, { Origin: "https://evil.example" }), h.setup, "shopify", 403],
      ["anon", sReq(null, { shopDomain: SHOP }), h.setup, "shopify", 401],
      ["GET", req("/api/connections/shopify/connect", "GET", jar), h.setup, "shopify", 405],
      ["path", sReq(jar, { shopDomain: SHOP }), h.setup, "../x", 404], ["demo", sReq(jar, { shopDomain: SHOP }), null, "shopify", 404],
    ];
    for (const [l, r, setup, tk, s] of bad) {
      const res = await startManagedConnect(r, setup, tk); expect(res.status, l).toBe(s); noCookies(res, ATTEMPT_COOKIE);
    }
    expect(h.apiCalls).toHaveLength(0);
    dropAuth(await run(h, err(401, "Unauthorized"), go));
  });
});

describe("the callback route", () => {
  it("forwards params/headers, caps ids, rejects bad attempts (D-4), stages grants, and relays reasons (C-5)", async () => {
    const h = createLiveHarness();
    const cb = (q = "?session_uri=s", c?: string | null) => completeManagedConnect(cbReq(q, c), h.setup);
    await run(h, redirectTo("connection=confirm"), () => cb("?session_uri=su_1&state=y"));
    expect(Object.fromEntries(new URL(h.apiCalls.at(-1)!.url).searchParams)).toEqual({ session_uri: "su_1" });
    const ok = await run(h, redirectTo("connection=connected"), () =>
      cb("?connected_account_id=ca_1&session_uri=su_1&status=success&code=x&state=y"));
    expect(expectLanding(ok)).toEqual({ connection: "connected" });
    const s = h.apiCalls.at(-1)!, u = new URL(s.url), sh = sentHeaders(s);
    expect([`${u.origin}${u.pathname}`, Object.fromEntries(u.searchParams), s.init.redirect, sh.get("x-zs-connect-attempt"),
      sh.get("x-zs-browser-key"), sh.get("cookie"), sh.get("authorization")])
      .toEqual([`${API_URL}/oauth/connections/callback`, { connected_account_id: "ca_1", session_uri: "su_1" }, "manual", ATT, KEY,
        null, null]);
    ckCleared(ok, CPATH, ATTEMPT_COOKIE, GRANT_COOKIE);
    await cb(`?session_uri=${"s".repeat(5000)}`, `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=short`);
    expect([new URL(h.apiCalls.at(-1)!.url).searchParams.get("session_uri")!.length,
      sentHeaders(h.apiCalls.at(-1)!).get("x-zs-browser-key")]).toEqual([2048, null]);
    const before = h.apiCalls.length;
    for (const c of [null, `${BROWSER_COOKIE}=${KEY}`, `${ATTEMPT_COOKIE}=zca1.short`]) {
      expect(expectLanding(await cb("?session_uri=s", c))).toEqual({ connection: "error", reason: "invalid_attempt" });
    }
    for (const c of [`${GRANT_COOKIE}=${GRANT}; ${BROWSER_COOKIE}=${KEY}`,
      `${GRANT_COOKIE}=${GRANT}; ${ATTEMPT_COOKIE}=zca1.short; ${BROWSER_COOKIE}=${KEY}`]) {
      const r = await cb("?session_uri=s", c);
      expect([expectLanding(r), ckVal(r, GRANT_COOKIE)]).toEqual([{ connection: "error", reason: "invalid_attempt" }, null]);
    }
    expect(h.apiCalls).toHaveLength(before);

    const staged = await run(h, redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }), () => cb());
    expect([expectLanding(staged), ckVal(staged, GRANT_COOKIE)]).toEqual([{ connection: "confirm" }, GRANT]);
    expect(staged.headers.get("location")).not.toContain(GRANT);
    expect(ckAttrs(staged, GRANT_COOKIE, /;\s*SameSite=Strict/, /;\s*HttpOnly/, CPATH, /;\s*Max-Age=600(;|$)/)).not.toMatch(/;\s*Secure/);
    noCookies(staged, ATTEMPT_COOKIE);
    const https = { ok: true as const, config: { ...h.config, trustProxy: true } };
    ckAttrs(await completeManagedConnect(new Request(`${ORIGIN}/api/connections/callback?session_uri=s`, {
      headers: { Cookie: `${ATTEMPT_COOKIE}=${ATT}`, "X-Forwarded-Proto": "https" },
    }), https), GRANT_COOKIE, /; Secure/);
    for (const g of [undefined, "zcg1.short", "nope"]) {
      const odd = await run(h, redirectTo("connection=confirm", g ? { "x-zs-connect-grant": g } : {}), () => cb());
      expect(expectLanding(odd)).toEqual({ connection: "error", reason: "unavailable" }); noCookies(odd, GRANT_COOKIE);
    }
    const pend = await run(h, redirectTo("connection=pending"), () => cb());
    expect([expectLanding(pend), setCookies(pend).size]).toEqual([{ connection: "pending" }, 0]);
    for (const api of [...["invalid_attempt", "browser_mismatch", "forbidden", "not_connected", "expired", "conflict"]
      .map((r) => redirectTo(`connection=error&reason=${r}`)), err(400, "ValidationFailed"), redirectTo("connection=connected")]) {
      expect(ckVal(await run(h, api, () => cb()), ATTEMPT_COOKIE)).toBeNull();
    }
    for (const api of [
      ...["attempt_changed", "rate_limited", "provider_unavailable"].map((r) => redirectTo(`connection=error&reason=${r}`)),
      redirectTo("connection=pending"), err(404, "NotFound"), err(503, "Internal"), redirectTo("connection=whatever"), boom,
    ]) {
      noCookies(await run(h, api, () => cb()), ATTEMPT_COOKIE, GRANT_COOKIE);
    }
    const withG = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}; ${GRANT_COOKIE}=${OTHER}`;
    ckCleared(await run(h, redirectTo("connection=connected"), () => cb("?session_uri=s", withG)), CPATH, GRANT_COOKIE);
    expect(ckVal(await run(h, redirectTo("connection=error&reason=expired"), () => cb("?session_uri=s", withG)), GRANT_COOKIE)).toBeNull();
    expect(ckVal(await run(h, redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }),
      () => cb("?session_uri=s", withG)), GRANT_COOKIE)).toBe(GRANT);
    for (const r of ["invalid_attempt", "browser_mismatch", "attempt_changed", "forbidden", "rate_limited", "conflict",
      "not_connected", "expired", "provider_unavailable"]) {
      expect(expectLanding(await run(h, redirectTo(`connection=error&reason=${r}`), () => cb())), r)
        .toEqual({ connection: "error", reason: r });
    }
    for (const [api, reason] of [[redirectTo("connection=error&reason=%3Cscript%3E"), "unavailable"],
      [redirectTo("connection=error"), "unavailable"], [redirectTo("connection=whatever"), "unavailable"],
      [err(400, "ValidationFailed"), "invalid_attempt"], [err(404, "NotFound"), "unavailable"], [boom, "unavailable"]] as const) {
      expect(expectLanding(await run(h, api, () => cb()))).toEqual({ connection: "error", reason });
    }
    expect(expectLanding(await completeManagedConnect(cbReq("?session_uri=s"), { ok: false, problem: "unset" })))
      .toEqual({ connection: "error", reason: "unavailable" });
    expect((await completeManagedConnect(cbReq("?session_uri=s"), null)).status).toBe(404);
  });
});

describe("status route, staged grant, sign-out, and generic proxy", () => {
  it("relays status outcomes, manages cookies, stages grants, and guards callers", async () => {
    const { harness: h, jar } = await signedInOwner();
    const st = (j = jar, hdr?: Record<string, string>, raw?: string, setup: typeof h.setup | null = h.setup) =>
      managedConnectStatus(stReq(j, hdr, raw), setup);
    const pend = await run(h, redirectTo("connection=pending"), () => st());
    const s = h.apiCalls.at(-1)!, sh = sentHeaders(s);
    expect([await pend.json(), pend.headers.get("cache-control"), s.url, sh.get("x-zs-connect-attempt"),
      sh.get("x-zs-browser-key"), sh.get("authorization")])
      .toEqual([{ connection: "pending" }, "no-store", `${API_URL}/oauth/connections/callback/status?`, ATT, KEY, null]);
    noCookies(pend, ATTEMPT_COOKIE, GRANT_COOKIE);
    for (const [q, body] of [["connection=connected", { connection: "connected" }],
      ["connection=error&reason=expired", { connection: "error", reason: "expired" }]] as const) {
      const r = await run(h, redirectTo(q), () => st()); expect(await r.json()).toEqual(body);
      ckCleared(r, CPATH, ATTEMPT_COOKIE, GRANT_COOKIE);
    }
    for (const api of [
      ...["attempt_changed", "rate_limited", "provider_unavailable"].map((r) => redirectTo(`connection=error&reason=${r}`)),
      err(503, "Internal"), boom,
    ]) {
      const r = await run(h, api, () => st()); expect((await r.json() as { connection: string }).connection).toBe("error");
      noCookies(r, ATTEMPT_COOKIE, GRANT_COOKIE);
    }
    expect(ckVal(await run(h, redirectTo("connection=error&reason=forbidden"), () => st()), ATTEMPT_COOKIE)).toBeNull();
    const conf = await run(h, redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }), () => st());
    expect([await conf.json(), ckVal(conf, GRANT_COOKIE)]).toEqual([{ connection: "confirm" }, GRANT]);
    ckAttrs(conf, GRANT_COOKIE, /; SameSite=Strict/);
    const before = h.apiCalls.length;
    expect((await st(new Jar())).status).toBe(401);
    expect((await st(jar, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect(await (await st(jar, {}, "")).json()).toEqual({ connection: "error", reason: "invalid_attempt" });
    expect((await managedConnectStatus(
      req("/api/connections/callback/status", "POST", jar, undefined, {}, sameOrigin()), h.setup)).status).toBe(405);
    expect((await st(jar, {}, undefined, null)).status).toBe(404);
    expect(h.apiCalls).toHaveLength(before);
  });

  it("reads, confirms, cancels, signs out, and isolates generic proxy (D-2, C-5)", async () => {
    const { harness: h, jar } = await signedInOwner();
    const read = (hdr?: Record<string, string>, extra?: Record<string, string>) =>
      readPendingConnection(pReq(jar, "GET", hdr, extra), h.setup);
    const conf = (gid = sha256(GRANT), extra?: Record<string, string>) =>
      confirmManagedConnect(cReq(jar, { grantId: gid }, extra), h.setup);
    const cancel = (m = "DELETE", hdr?: Record<string, string>, extra?: Record<string, string>,
      setup: typeof h.setup | null = h.setup, j = jar) => cancelPendingConnection(pReq(j, m, hdr, extra), setup);

    const r = await run(h, okJson(PENDING), () => read({ "x-zs-connect-grant": OTHER }));
    const rs = h.apiCalls.at(-1)!;
    expect([r.status, await r.json(), r.headers.get("cache-control"), rs.url, sentHeaders(rs).get("x-zs-connect-grant"),
      sentHeaders(rs).get("cookie")]).toEqual([200, PENDING, "no-store", `${API_URL}/v1/connections/pending`, GRANT, null]);
    expect(sentHeaders(rs).get("authorization")).toMatch(/^Bearer /); noCookies(r, GRANT_COOKIE);
    const gone = await run(h, err(404, "NotFound"), () => read()); expect(gone.status).toBe(404); ckCleared(gone, CPATH, GRANT_COOKIE);
    for (const api of [err(503, "Internal"), boom]) {
      const out = await run(h, api, () => read()); expect([502, 503]).toContain(out.status); noCookies(out, GRANT_COOKIE);
    }
    const ok = await run(h, okJson({ actionId: "a-1", result: {} }), () => conf());
    const cs = h.apiCalls.at(-1)!;
    expect([ok.status, cs.url, sentHeaders(cs).get("x-zs-connect-grant"), sentHeaders(cs).get("idempotency-key"), sentBody(cs),
      ckVal(ok, GRANT_COOKIE)]).toEqual([200, `${API_URL}/v1/connections/confirm`, GRANT, "c-1", { grantId: sha256(GRANT) }, null]);
    noCookies(ok, ATTEMPT_COOKIE);
    for (const [st, code] of [[403, "Forbidden"], [404, "NotFound"], [409, "Conflict"]] as const) {
      const res = await run(h, err(st, code), () => conf());
      expect([res.status, ckVal(res, GRANT_COOKIE)], `${st}`).toEqual([st, null]); noCookies(res, ATTEMPT_COOKIE);
    }
    for (const api of [err(500, "Internal"), err(503, "Internal"), err(429, "RateLimited"), boom]) {
      noCookies(await run(h, api, () => conf()), GRANT_COOKIE);
    }
    const rep = await run(h, err(409, "Conflict"), () => conf(sha256(OTHER)));
    expect(rep.status).toBe(409); noCookies(rep, GRANT_COOKIE);
    noCookies(await run(h, okJson({ actionId: "a-1", result: {} }), () => conf(sha256(OTHER))), GRANT_COOKIE);
    let before = h.apiCalls.length;
    expect((await read({}, {})).status).toBe(404); expect((await read({ "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await conf(sha256(GRANT), {})).status).toBe(404);
    expect((await confirmManagedConnect(req("/api/connections/confirm", "POST", jar, "grantId=x", { [GRANT_COOKIE]: GRANT },
      { "Content-Type": "application/x-www-form-urlencoded", ...sameOrigin() }), h.setup)).status).toBe(400);
    expect((await confirmManagedConnect(cReq(jar, {}, { [GRANT_COOKIE]: GRANT }, { "Sec-Fetch-Site": "cross-site" }), h.setup))
      .status).toBe(403);
    expect(h.apiCalls).toHaveLength(before);
    h.api = err(401, "Unauthorized"); dropAuth(await read()); dropAuth(await conf());

    const cr = await run(h, okJson({ cancelled: true, revokeFailed: false }), () => cancel());
    expect([cr.status, await cr.json(), cr.headers.get("cache-control")])
      .toEqual([200, { cancelled: true, revokeFailed: false }, "no-store"]);
    ckCleared(cr, CPATH, GRANT_COOKIE, ATTEMPT_COOKIE); noCookies(cr, BROWSER_COOKIE);
    const ds = h.apiCalls.at(-1)!, dh = sentHeaders(ds);
    expect([ds.url, ds.init.method, dh.get("x-zs-connect-attempt"), dh.get("x-zs-connect-grant"), dh.get("cookie")])
      .toEqual([`${API_URL}/v1/connections/pending`, "DELETE", ATT, GRANT, null]);
    expect(dh.get("authorization")).toMatch(/^Bearer /);
    const rev = await run(h, okJson({ cancelled: true, revokeFailed: true }), () => cancel());
    expect([await rev.json(), ckVal(rev, GRANT_COOKIE)]).toEqual([{ cancelled: true, revokeFailed: true }, null]);
    for (const [extra, eg, ea] of [[{ [GRANT_COOKIE]: GRANT }, GRANT, null], [{ [ATTEMPT_COOKIE]: ATT }, null, ATT]] as const) {
      await cancel("DELETE", {}, extra); const ch = sentHeaders(h.apiCalls.at(-1)!);
      expect([ch.get("x-zs-connect-grant"), ch.get("x-zs-connect-attempt")]).toEqual([eg, ea]);
    }
    const c404 = await run(h, err(404, "NotFound"), () => cancel());
    expect(c404.status).toBe(404); ckCleared(c404, CPATH, GRANT_COOKIE, ATTEMPT_COOKIE);
    for (const [st, code, extra] of [[429, "RateLimited", { "Retry-After": "30" }], [409, "Conflict", {}],
      [403, "Forbidden", {}], [500, "Internal", {}], [503, "Unavailable", {}]] as const) {
      const rr = await run(h, err(st, code, extra), () => cancel());
      expect([rr.status, (await rr.json() as { error: { code: string } }).error.code], `${st}`).toEqual([st, code]);
      if (st === 429) expect(rr.headers.get("retry-after")).toBe("30"); noCookies(rr, GRANT_COOKIE, ATTEMPT_COOKIE);
    }
    const down = await run(h, boom, () => cancel()); expect(down.status).toBe(502); noCookies(down, GRANT_COOKIE, ATTEMPT_COOKIE);
    before = h.apiCalls.length;
    expect((await cancel("DELETE", {}, {})).status).toBe(204);
    const unset = await cancel("DELETE", {}, undefined, { ok: false, problem: "unset" });
    expect([unset.status, unset.headers.get("set-cookie")]).toEqual([503, null]);
    const cross = await cancel("DELETE", { "Sec-Fetch-Site": "cross-site" });
    expect([cross.status, setCookies(cross).size]).toEqual([403, 0]);
    expect((await cancel("POST")).status).toBe(405); expect((await cancel("DELETE", {}, undefined, null)).status).toBe(404);
    const anon = await cancel("DELETE", {}, undefined, h.setup, new Jar());
    expect(anon.status).toBe(401); noCookies(anon, GRANT_COOKIE); expect(h.apiCalls).toHaveLength(before);
    dropAuth(await run(h, err(401, "Unauthorized"), () => cancel()));

    const out = await signOut(req("/api/sign-out", "POST", jar, undefined, {}, sameOrigin()), h.setup);
    expect(out.status).toBe(204); ckCleared(out, CPATH, ...ALL);
    for (const n of ALL) ckAttrs(out, n, /; HttpOnly/); ckAttrs(out, GRANT_COOKIE, /; SameSite=Strict/);
    const call = (m: string, p: string, b?: unknown) => proxyApiRequest(
      req(`/api/${p}`, m, jar, b, { ...BOTH, [BROWSER_COOKIE]: KEY }, { "Idempotency-Key": "d-1", Origin: ORIGIN }), p.split("/"), h.setup);
    expect((await run(h, okJson({ items: [] }), () => call("GET", "v1/connections"))).status).toBe(200);
    const ls = h.apiCalls.at(-1)!;
    expect([ls.url, sentHeaders(ls).get("x-zs-connect-grant"), sentHeaders(ls).get("x-zs-connect-attempt"),
      sentHeaders(ls).get("cookie")]).toEqual([`${API_URL}/v1/connections`, null, null, null]);
    const disc = await run(h, okJson({ actionId: ID, result: { revokeFailed: false } }),
      () => call("POST", `v1/connections/${ID}/disconnect`, {}));
    expect([disc.status, h.apiCalls.at(-1)!.url, sentHeaders(h.apiCalls.at(-1)!).get("idempotency-key")])
      .toEqual([200, `${API_URL}/v1/connections/${ID}/disconnect`, "d-1"]); noCookies(disc, GRANT_COOKIE);
    before = h.apiCalls.length;
    for (const [m, p, b] of [
      ["GET", "v1/connections/pending"], ["DELETE", "v1/connections/pending"],
      ["POST", "v1/connections/confirm", { grantId: sha256(GRANT) }], ["POST", "v1/connections/shopify/connect", { shopDomain: SHOP }],
      ["POST", "v1/connections", {}], ["PUT", "v1/connections", {}], ["DELETE", `v1/connections/${ID}`],
      ["GET", `v1/connections/${ID}/disconnect`], ["POST", `v1/connections/${ID}/disconnect/x`, {}],
      ["GET", "oauth/connections/callback"],
    ] as Array<[string, string, unknown?]>) expect((await call(m, p, b)).status, `${m} ${p}`).toBe(404);
    expect(h.apiCalls).toHaveLength(before);
  });
});
