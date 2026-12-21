// connections.md C-4, C-5, D-2, D-4, google-calendar.md G-1, G-2: managed & Google Calendar connect flows.
import { describe, expect, it } from "vitest";
import { CONNECT_COOKIE, GRANT_COOKIE as GCAL_GRANT, completeGoogleConnect, discardPendingGrant } from "../src/lib/server/calendar-connect";
import {
  cancelPendingConnection, completeManagedConnect, confirmManagedConnect, managedConnectStatus,
  readPendingConnection, startManagedConnect,
} from "../src/lib/server/connections-connect";
import { ATTEMPT_COOKIE, BROWSER_COOKIE, GRANT_COOKIE } from "../src/lib/server/connections-cookies";
import { signOut } from "../src/lib/server/sign-in";
import {
  apiErr, boomApi, ckAttrs, ckCleared, ckVal, errApi, errCode, expectDropAuth, expectLanding, hdr, httpsSetup, liveReq,
  noCookies, okJson, proxyReq, redirectTo, runApi, sentBody, sha256, signedInOwner, UNSET, verifyBoundStart, type ApiFn,
} from "./dashboard-kit";
import { API_URL, createLiveHarness, Jar, ORIGIN, sameOrigin, setCookies } from "./helpers/live";

const AUTH_URL = "https://connect.composio.test/link/lk_1", SHOP = "halden-rowe.myshopify.com", KEY = "k".repeat(43);
const G_AUTH = "https://accounts.google.test/o/oauth2/v2/auth?state=s", G_GRANT = `zgg1.${"g".repeat(120)}.${"t".repeat(43)}`;
const ATT = `zca1.${"a".repeat(100)}.${"t".repeat(43)}`, GRANT = `zcg1.${"g".repeat(120)}.${"t".repeat(43)}`;
const OTHER = `zcg1.${"h".repeat(120)}.${"t".repeat(43)}`, ID = "6f1d2b6e-8a4b-4c1e-9d55-0d6c1f2a3b4c";
const CPATH = /; Path=\/api\/connections(;|$)/, APATH = /; Path=\/api(;|$)/;
const ALL = [BROWSER_COOKIE, ATTEMPT_COOKIE, GRANT_COOKIE] as const, BOTH = { [GRANT_COOKIE]: GRANT, [ATTEMPT_COOKIE]: ATT };
const PENDING = { grantId: sha256(GRANT), toolkit: "shopify", shopDomain: SHOP, accountLabel: "Halden Rowe",
  expiresAt: "2026-11-06T12:10:00.000Z", tokensWithAccess: 2 };
const okStart: ApiFn = async () => Response.json({ authorizeUrl: AUTH_URL }, { headers: { "x-zs-connect-attempt": ATT } });
const sReq = (jar: Jar | null, body: unknown, extra: Record<string, string> = {}, h: Record<string, string> = {}) =>
  liveReq("/api/connections/shopify/connect", "POST", jar, body, extra, { "Idempotency-Key": "k-1", Origin: ORIGIN, ...h });
const cbReq = (q: string, c: string | null = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}`) =>
  new Request(`${ORIGIN}/api/connections/callback${q}`, { headers: c === null ? {} : { Cookie: c } });
const stReq = (jar: Jar, h: Record<string, string> = {}, raw = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}`) =>
  liveReq("/api/connections/callback/status", "GET", jar, undefined,
    Object.fromEntries(raw.split("; ").filter(Boolean).map((p) => p.split("=") as [string, string])), { ...sameOrigin(), ...h });
const pReq = (jar: Jar, m = "GET", h: Record<string, string> = {}, extra: Record<string, string> = BOTH) =>
  liveReq("/api/connections/pending", m, jar, undefined, extra, { ...sameOrigin(), ...h });
const cReq = (jar: Jar, body: unknown, extra: Record<string, string> = BOTH, h: Record<string, string> = {}) =>
  liveReq("/api/connections/confirm", "POST", jar, body, extra, { "Idempotency-Key": "c-1", ...sameOrigin(), ...h });
const rawReq = (path: string, init: RequestInit) => new Request(`${ORIGIN}${path}`, init);
const chkNo = (r: Response, st: number, ...cks: string[]) => { expect(r.status).toBe(st); noCookies(r, ...cks); };
const chkClr = (r: Response, st: number, re: RegExp, ...cks: string[]) => { expect(r.status).toBe(st); ckCleared(r, re, ...cks); };

describe("managed connections & Google Calendar connect lifecycles (C-4, C-5, D-2, D-4, G-1, G-2)", () => {
  it("managed start & callback: browser binding, refusals, input guards, staged grants, reasons", async () => {
    const { harness: h, jar } = await signedInOwner();
    const go = () => startManagedConnect(sReq(jar, { shopDomain: SHOP }), h.setup, "shopify");
    h.api = okStart;
    const res = await verifyBoundStart({
      h, jar, cookie: BROWSER_COOKIE, pathRe: CPATH, url: `${API_URL}/v1/connections/shopify/connect`,
      authUrl: AUTH_URL, baseBody: { shopDomain: SHOP }, extraCookies: [ATTEMPT_COOKIE],
      start: (j, b, ex, hd, setup = h.setup) => startManagedConnect(sReq(j, b, ex, hd), setup, "shopify"),
    });
    expect([res.headers.get("cache-control"), ckVal(res, ATTEMPT_COOKIE)]).toEqual(["no-store", ATT]);
    ckCleared(res, CPATH, GRANT_COOKIE);
    for (const [s, c] of [[400, "ValidationFailed"], [403, "Forbidden"], [404, "NotFound"], [409, "Conflict"],
      [503, "Internal"]] as const) chkNo(await runApi(h, errApi(s, c), go), s, ...ALL);
    const lim = await runApi(h, errApi(429, "RateLimited", { "Retry-After": "120" }), go);
    expect([lim.status, lim.headers.get("retry-after"), setCookies(lim).size]).toEqual([429, "120", 0]);
    for (const [att, url] of [[null, AUTH_URL], ["zca1.short", AUTH_URL], [ATT, "http://insecure.test/x"],
      [ATT, "javascript:alert(1)"]] as const) {
      chkNo(await runApi(h, async () => Response.json({ authorizeUrl: url }, { headers: att ? { "x-zs-connect-attempt": att } : {} }),
        go), 502, ATTEMPT_COOKIE);
    }
    chkNo(await runApi(h, boomApi, go), 502, ATTEMPT_COOKIE); h.apiCalls.length = 0; h.api = okStart;
    for (const [r, setup, tk, s] of [
      ...["[]", "null", "\"x\"", "{"].map((b): [Request, typeof h.setup, string, number] => [sReq(jar, b), h.setup, "shopify", 400]),
      [sReq(jar, "shopDomain=x", {}, { "Content-Type": "application/x-www-form-urlencoded" }), h.setup, "shopify", 400],
      [sReq(jar, { shopDomain: SHOP }, {}, { Origin: "https://evil.example" }), h.setup, "shopify", 403],
      [sReq(null, { shopDomain: SHOP }), h.setup, "shopify", 401],
      [liveReq("/api/connections/shopify/connect", "GET", jar), h.setup, "shopify", 405],
      [sReq(jar, { shopDomain: SHOP }), h.setup, "../x", 404], [sReq(jar, { shopDomain: SHOP }), null, "shopify", 404],
    ] as Array<[Request, Parameters<typeof startManagedConnect>[1], string, number]>) {
      chkNo(await startManagedConnect(r, setup, tk), s, ATTEMPT_COOKIE);
    }
    expect(h.apiCalls).toHaveLength(0);
    expectDropAuth(await runApi(h, errApi(401, "Unauthorized"), go), CPATH, ...ALL);

    const ch = createLiveHarness(), cb = (q = "?session_uri=s", c?: string | null) => completeManagedConnect(cbReq(q, c), ch.setup);
    const cbA = (api: ApiFn, q = "?session_uri=s", c?: string | null) => runApi(ch, api, () => cb(q, c));
    await cbA(redirectTo("connection=confirm"), "?session_uri=su_1&state=y");
    expect(Object.fromEntries(new URL(ch.apiCalls.at(-1)!.url).searchParams)).toEqual({ session_uri: "su_1" });
    const ok = await cbA(redirectTo("connection=connected"), "?connected_account_id=ca_1&session_uri=su_1&status=success&code=x&state=y");
    const s = ch.apiCalls.at(-1)!, u = new URL(s.url);
    expect([expectLanding(ok), `${u.origin}${u.pathname}`, Object.fromEntries(u.searchParams), s.init.redirect,
      hdr(s, "x-zs-connect-attempt"), hdr(s, "x-zs-browser-key"), hdr(s, "cookie"), hdr(s, "authorization")]).toEqual([
      { connection: "connected" }, `${API_URL}/oauth/connections/callback`, { connected_account_id: "ca_1", session_uri: "su_1" },
      "manual", ATT, KEY, null, null]);
    ckCleared(ok, CPATH, ATTEMPT_COOKIE, GRANT_COOKIE);
    await cb(`?session_uri=${"s".repeat(5000)}`, `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=short`);
    expect([new URL(ch.apiCalls.at(-1)!.url).searchParams.get("session_uri")!.length, hdr(ch.apiCalls.at(-1)!, "x-zs-browser-key")])
      .toEqual([2048, null]);
    const before = ch.apiCalls.length;
    for (const [c, clrG] of [[null, false], [`${BROWSER_COOKIE}=${KEY}`, false], [`${ATTEMPT_COOKIE}=zca1.short`, false],
      [`${GRANT_COOKIE}=${GRANT}; ${BROWSER_COOKIE}=${KEY}`, true],
      [`${GRANT_COOKIE}=${GRANT}; ${ATTEMPT_COOKIE}=zca1.short; ${BROWSER_COOKIE}=${KEY}`, true]] as const) {
      const r = await cb("?session_uri=s", c);
      expect(expectLanding(r)).toEqual({ connection: "error", reason: "invalid_attempt" });
      if (clrG) expect(ckVal(r, GRANT_COOKIE)).toBeNull();
    }
    expect(ch.apiCalls).toHaveLength(before);
    const staged = await cbA(redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }));
    expect([expectLanding(staged), ckVal(staged, GRANT_COOKIE), staged.headers.get("location")!.includes(GRANT)])
      .toEqual([{ connection: "confirm" }, GRANT, false]);
    expect(ckAttrs(staged, GRANT_COOKIE, /;\s*SameSite=Strict/, /;\s*HttpOnly/, CPATH, /;\s*Max-Age=600(;|$)/)).not.toMatch(/;\s*Secure/);
    noCookies(staged, ATTEMPT_COOKIE);
    ckAttrs(await completeManagedConnect(rawReq("/api/connections/callback?session_uri=s", {
      headers: { Cookie: `${ATTEMPT_COOKIE}=${ATT}`, "X-Forwarded-Proto": "https" },
    }), httpsSetup(ch)), GRANT_COOKIE, /; Secure/);
    for (const g of [undefined, "zcg1.short", "nope"]) {
      const odd = await cbA(redirectTo("connection=confirm", g ? { "x-zs-connect-grant": g } : {}));
      expect(expectLanding(odd)).toEqual({ connection: "error", reason: "unavailable" }); noCookies(odd, GRANT_COOKIE);
    }
    const pend = await cbA(redirectTo("connection=pending"));
    expect([expectLanding(pend), setCookies(pend).size]).toEqual([{ connection: "pending" }, 0]);
    const clears = ["invalid_attempt", "browser_mismatch", "forbidden", "not_connected", "expired", "conflict"];
    for (const [api, reason, clr] of [
      ...[...clears, "attempt_changed", "rate_limited", "provider_unavailable"].map((r): [ApiFn, string, boolean] =>
        [redirectTo(`connection=error&reason=${r}`), r, clears.includes(r)]),
      [redirectTo("connection=error&reason=%3Cscript%3E"), "unavailable", false], [redirectTo("connection=error"), "unavailable", false],
      [redirectTo("connection=whatever"), "unavailable", false], [errApi(400, "ValidationFailed"), "invalid_attempt", true],
      [errApi(404, "NotFound"), "unavailable", false], [errApi(503, "Internal"), "unavailable", false], [boomApi, "unavailable", false],
    ] as Array<[ApiFn, string, boolean]>) {
      const out = await cbA(api); expect(expectLanding(out), reason).toEqual({ connection: "error", reason });
      if (clr) expect(ckVal(out, ATTEMPT_COOKIE), reason).toBeNull(); else noCookies(out, ATTEMPT_COOKIE, GRANT_COOKIE);
    }
    const withG = `${ATTEMPT_COOKIE}=${ATT}; ${BROWSER_COOKIE}=${KEY}; ${GRANT_COOKIE}=${OTHER}`;
    ckCleared(await cbA(redirectTo("connection=connected"), "?session_uri=s", withG), CPATH, GRANT_COOKIE);
    expect([
      ckVal(await cbA(redirectTo("connection=error&reason=expired"), "?session_uri=s", withG), GRANT_COOKIE),
      ckVal(await cbA(redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }), "?session_uri=s", withG), GRANT_COOKIE),
      expectLanding(await completeManagedConnect(cbReq("?session_uri=s"), UNSET)),
      (await completeManagedConnect(cbReq("?session_uri=s"), null)).status,
    ]).toEqual([null, GRANT, { connection: "error", reason: "unavailable" }, 404]);
  });

  it("managed status, pending/confirm/cancel, sign-out, and generic proxy isolation", async () => {
    const { harness: h, jar } = await signedInOwner();
    const st = (j = jar, hd?: Record<string, string>, raw?: string, setup: typeof h.setup | null = h.setup) =>
      managedConnectStatus(stReq(j, hd, raw), setup);
    const read = (hd?: Record<string, string>, extra?: Record<string, string>) =>
      readPendingConnection(pReq(jar, "GET", hd, extra), h.setup);
    const conf = (gid = sha256(GRANT), extra?: Record<string, string>) =>
      confirmManagedConnect(cReq(jar, { grantId: gid }, extra), h.setup);
    const cancel = (m = "DELETE", hd?: Record<string, string>, extra?: Record<string, string>,
      setup: typeof h.setup | null = h.setup, j = jar) => cancelPendingConnection(pReq(j, m, hd, extra), setup);
    const stA = (api: ApiFn) => runApi(h, api, () => st());
    const rdA = (api: ApiFn, hd?: Record<string, string>) => runApi(h, api, () => read(hd));
    const cfA = (api: ApiFn, gid?: string) => runApi(h, api, () => conf(gid));
    const cnA = (api: ApiFn) => runApi(h, api, () => cancel());

    const pend = await stA(redirectTo("connection=pending")), s = h.apiCalls.at(-1)!;
    expect([await pend.json(), pend.headers.get("cache-control"), s.url, hdr(s, "x-zs-connect-attempt"),
      hdr(s, "x-zs-browser-key"), hdr(s, "authorization")])
      .toEqual([{ connection: "pending" }, "no-store", `${API_URL}/oauth/connections/callback/status?`, ATT, KEY, null]);
    noCookies(pend, ATTEMPT_COOKIE, GRANT_COOKIE);
    for (const [q, body] of [["connection=connected", { connection: "connected" }],
      ["connection=error&reason=expired", { connection: "error", reason: "expired" }]] as const) {
      const r = await stA(redirectTo(q)); expect(await r.json()).toEqual(body); ckCleared(r, CPATH, ATTEMPT_COOKIE, GRANT_COOKIE);
    }
    for (const api of [
      ...["attempt_changed", "rate_limited", "provider_unavailable"].map((r) => redirectTo(`connection=error&reason=${r}`)),
      errApi(503, "Internal"), boomApi,
    ]) { const r = await stA(api); expect((await r.json() as { connection: string }).connection).toBe("error");
      noCookies(r, ATTEMPT_COOKIE, GRANT_COOKIE); }
    const stConf = await stA(redirectTo("connection=confirm", { "x-zs-connect-grant": GRANT }));
    expect([ckVal(await stA(redirectTo("connection=error&reason=forbidden")), ATTEMPT_COOKIE), await stConf.json(),
      ckVal(stConf, GRANT_COOKIE)]).toEqual([null, { connection: "confirm" }, GRANT]);
    ckAttrs(stConf, GRANT_COOKIE, /; SameSite=Strict/);
    let before = h.apiCalls.length;
    expect([(await st(new Jar())).status, (await st(jar, { "Sec-Fetch-Site": "cross-site" })).status, await (await st(jar, {}, "")).json(),
      (await managedConnectStatus(liveReq("/api/connections/callback/status", "POST", jar, undefined, {}, sameOrigin()), h.setup)).status,
      (await st(jar, {}, undefined, null)).status, h.apiCalls.length])
      .toEqual([401, 403, { connection: "error", reason: "invalid_attempt" }, 405, 404, before]);

    const r = await rdA(okJson(PENDING), { "x-zs-connect-grant": OTHER }), rs = h.apiCalls.at(-1)!;
    expect([r.status, await r.json(), r.headers.get("cache-control"), rs.url, hdr(rs, "x-zs-connect-grant"), hdr(rs, "cookie")])
      .toEqual([200, PENDING, "no-store", `${API_URL}/v1/connections/pending`, GRANT, null]);
    expect(hdr(rs, "authorization")).toMatch(/^Bearer /); noCookies(r, GRANT_COOKIE);
    chkClr(await rdA(errApi(404, "NotFound")), 404, CPATH, GRANT_COOKIE);
    for (const api of [errApi(503, "Internal"), boomApi]) {
      const out = await rdA(api); expect([502, 503]).toContain(out.status); noCookies(out, GRANT_COOKIE);
    }
    const ok = await cfA(okJson({ actionId: "a-1", result: {} })), cs = h.apiCalls.at(-1)!;
    expect([ok.status, cs.url, hdr(cs, "x-zs-connect-grant"), hdr(cs, "idempotency-key"), sentBody(cs), ckVal(ok, GRANT_COOKIE)])
      .toEqual([200, `${API_URL}/v1/connections/confirm`, GRANT, "c-1", { grantId: sha256(GRANT) }, null]);
    noCookies(ok, ATTEMPT_COOKIE);
    for (const [stCode, code] of [[403, "Forbidden"], [404, "NotFound"], [409, "Conflict"]] as const) {
      const res = await cfA(errApi(stCode, code));
      expect([res.status, ckVal(res, GRANT_COOKIE)], `${stCode}`).toEqual([stCode, null]); noCookies(res, ATTEMPT_COOKIE);
    }
    for (const api of [errApi(500, "Internal"), errApi(503, "Internal"), errApi(429, "RateLimited"), boomApi]) {
      noCookies(await cfA(api), GRANT_COOKIE);
    }
    chkNo(await cfA(errApi(409, "Conflict"), sha256(OTHER)), 409, GRANT_COOKIE);
    noCookies(await cfA(okJson({ actionId: "a-1", result: {} }), sha256(OTHER)), GRANT_COOKIE);
    before = h.apiCalls.length;
    expect([(await read({}, {})).status, (await read({ "Sec-Fetch-Site": "cross-site" })).status, (await conf(sha256(GRANT), {})).status,
      (await confirmManagedConnect(liveReq("/api/connections/confirm", "POST", jar, "grantId=x", { [GRANT_COOKIE]: GRANT },
        { "Content-Type": "application/x-www-form-urlencoded", ...sameOrigin() }), h.setup)).status,
      (await confirmManagedConnect(cReq(jar, {}, { [GRANT_COOKIE]: GRANT }, { "Sec-Fetch-Site": "cross-site" }), h.setup)).status,
      h.apiCalls.length]).toEqual([404, 403, 404, 400, 403, before]);
    h.api = errApi(401, "Unauthorized"); expectDropAuth(await read(), CPATH, ...ALL); expectDropAuth(await conf(), CPATH, ...ALL);

    const cr = await cnA(okJson({ cancelled: true, revokeFailed: false })), ds = h.apiCalls.at(-1)!;
    expect([cr.status, await cr.json(), cr.headers.get("cache-control"), ds.url, ds.init.method, hdr(ds, "x-zs-connect-attempt"),
      hdr(ds, "x-zs-connect-grant"), hdr(ds, "cookie")]).toEqual([200, { cancelled: true, revokeFailed: false }, "no-store",
      `${API_URL}/v1/connections/pending`, "DELETE", ATT, GRANT, null]);
    ckCleared(cr, CPATH, GRANT_COOKIE, ATTEMPT_COOKIE); noCookies(cr, BROWSER_COOKIE);
    expect(hdr(ds, "authorization")).toMatch(/^Bearer /);
    const rev = await cnA(okJson({ cancelled: true, revokeFailed: true }));
    expect([await rev.json(), ckVal(rev, GRANT_COOKIE)]).toEqual([{ cancelled: true, revokeFailed: true }, null]);
    for (const [extra, eg, ea] of [[{ [GRANT_COOKIE]: GRANT }, GRANT, null], [{ [ATTEMPT_COOKIE]: ATT }, null, ATT]] as const) {
      await cancel("DELETE", {}, extra); const c = h.apiCalls.at(-1)!;
      expect([hdr(c, "x-zs-connect-grant"), hdr(c, "x-zs-connect-attempt")]).toEqual([eg, ea]);
    }
    chkClr(await cnA(errApi(404, "NotFound")), 404, CPATH, GRANT_COOKIE, ATTEMPT_COOKIE);
    for (const [stCode, code, extra] of [[429, "RateLimited", { "Retry-After": "30" }], [409, "Conflict", {}],
      [403, "Forbidden", {}], [500, "Internal", {}], [503, "Unavailable", {}]] as const) {
      const rr = await cnA(errApi(stCode, code, extra)); expect([rr.status, await errCode(rr)], `${stCode}`).toEqual([stCode, code]);
      if (stCode === 429) expect(rr.headers.get("retry-after")).toBe("30"); noCookies(rr, GRANT_COOKIE, ATTEMPT_COOKIE);
    }
    chkNo(await cnA(boomApi), 502, GRANT_COOKIE, ATTEMPT_COOKIE); before = h.apiCalls.length;
    const unset = await cancel("DELETE", {}, undefined, UNSET), cross = await cancel("DELETE", { "Sec-Fetch-Site": "cross-site" });
    const anon = await cancel("DELETE", {}, undefined, h.setup, new Jar());
    expect([(await cancel("DELETE", {}, {})).status, unset.status, unset.headers.get("set-cookie"), cross.status, setCookies(cross).size,
      (await cancel("POST")).status, (await cancel("DELETE", {}, undefined, null)).status, anon.status, h.apiCalls.length])
      .toEqual([204, 503, null, 403, 0, 405, 404, 401, before]);
    noCookies(anon, GRANT_COOKIE); expectDropAuth(await cnA(errApi(401, "Unauthorized")), CPATH, ...ALL);

    const out = await signOut(liveReq("/api/sign-out", "POST", jar, undefined, {}, sameOrigin()), h.setup);
    chkClr(out, 204, CPATH, ...ALL);
    for (const n of ALL) ckAttrs(out, n, /; HttpOnly/); ckAttrs(out, GRANT_COOKIE, /; SameSite=Strict/);
    const call = (m: string, p: string, b?: unknown) =>
      proxyReq(h, jar, m, p, b, { "Idempotency-Key": "d-1", Origin: ORIGIN }, { ...BOTH, [BROWSER_COOKIE]: KEY });
    expect((await runApi(h, okJson({ items: [] }), () => call("GET", "v1/connections"))).status).toBe(200);
    const ls = h.apiCalls.at(-1)!;
    const disc = await runApi(h, okJson({ actionId: ID, result: { revokeFailed: false } }),
      () => call("POST", `v1/connections/${ID}/disconnect`, {}));
    expect([ls.url, hdr(ls, "x-zs-connect-grant"), hdr(ls, "x-zs-connect-attempt"), hdr(ls, "cookie"),
      disc.status, h.apiCalls.at(-1)!.url, hdr(h.apiCalls.at(-1)!, "idempotency-key")])
      .toEqual([`${API_URL}/v1/connections`, null, null, null, 200, `${API_URL}/v1/connections/${ID}/disconnect`, "d-1"]);
    noCookies(disc, GRANT_COOKIE); before = h.apiCalls.length;
    for (const [m, p, b] of [
      ["GET", "v1/connections/pending"], ["DELETE", "v1/connections/pending"],
      ["POST", "v1/connections/confirm", { grantId: sha256(GRANT) }], ["POST", "v1/connections/shopify/connect", { shopDomain: SHOP }],
      ["POST", "v1/connections", {}], ["PUT", "v1/connections", {}], ["DELETE", `v1/connections/${ID}`],
      ["GET", `v1/connections/${ID}/disconnect`], ["POST", `v1/connections/${ID}/disconnect/x`, {}], ["GET", "oauth/connections/callback"],
    ] as Array<[string, string, unknown?]>) expect((await call(m, p, b)).status, `${m} ${p}`).toBe(404);
    expect(h.apiCalls).toHaveLength(before);
  });

  it("Google Calendar: browser binding, callback, staged grant, pending/confirm/discard/sign-out/401", async () => {
    const { harness: h, jar } = await signedInOwner();
    const start = (j = jar, body: unknown = { resourceId: ID }, extra: Record<string, string> = {},
      hd: Record<string, string> = {}, setup = h.setup) =>
      proxyReq(h, j, "POST", "v1/calendar/google/connect", body, { "Idempotency-Key": "k-1", Origin: ORIGIN, ...hd }, extra, setup);
    h.api = okJson({ authorizeUrl: G_AUTH });
    await verifyBoundStart({
      h, jar, cookie: CONNECT_COOKIE, pathRe: APATH, url: `${API_URL}/v1/calendar/google/connect`,
      authUrl: G_AUTH, baseBody: { resourceId: ID }, start,
    });
    for (const [st, code] of [[403, "Forbidden"], [404, "NotFound"], [409, "Conflict"]] as const) {
      h.api = errApi(st, code); chkNo(await start(), st, CONNECT_COOKIE);
    }
    h.apiCalls.length = 0;
    for (const body of ["[]", "null", "\"x\"", "{"]) chkNo(await start(jar, body), 400, CONNECT_COOKIE);
    expect(h.apiCalls).toHaveLength(0); h.api = okJson({ actionId: ID, result: {} });
    const disc = await proxyReq(h, jar, "POST", `v1/calendar/connections/${ID}/disconnect`, {},
      { "Idempotency-Key": "k-3", Origin: ORIGIN });
    const list = await proxyReq(h, jar, "GET", "v1/calendar/connections");
    expect([disc.status, sentBody(h.apiCalls.at(-2)!), list.status, h.apiCalls.at(-1)!.url])
      .toEqual([200, {}, 200, `${API_URL}/v1/calendar/connections`]);
    noCookies(disc, CONNECT_COOKIE);

    const gh = createLiveHarness();
    const gCbReq = (q: string, c: string | null = `${CONNECT_COOKIE}=${KEY}`) =>
      rawReq(`/api/calendar/google/callback${q}`, { headers: c === null ? {} : { Cookie: c } });
    const gCb = (q: string, c?: string | null) => completeGoogleConnect(gCbReq(q, c), gh.setup);
    gh.api = redirectTo("calendar=connected");
    expect(expectLanding(await gCb("?state=zgs1.a.b&code=4%2Fc&scope=x&iss=y&error=z"))).toEqual({ calendar: "connected" });
    const sent = gh.apiCalls.at(-1)!, u = new URL(sent.url);
    expect([`${u.origin}${u.pathname}`, Object.fromEntries(u.searchParams), sent.init.redirect, hdr(sent, "x-zs-browser-key"),
      hdr(sent, "cookie"), hdr(sent, "authorization")])
      .toEqual([`${API_URL}/oauth/google/callback`, { state: "zgs1.a.b", code: "4/c", error: "z" }, "manual", KEY, null, null]);
    gh.api = redirectTo("calendar=error&reason=browser_mismatch");
    for (const c of [null, `${CONNECT_COOKIE}=short`, `other=${KEY}`]) {
      expect([expectLanding(await gCb("?state=s&code=c", c)), hdr(gh.apiCalls.at(-1)!, "x-zs-browser-key")])
        .toEqual([{ calendar: "error", reason: "browser_mismatch" }, null]);
    }
    for (const [api, reason] of [[errApi(400, "ValidationFailed"), "invalid_state"], [errApi(404, "NotFound"), "unavailable"],
      [async () => new Response("down", { status: 503 }), "unavailable"], [boomApi, "unavailable"],
      [redirectTo("calendar=error&reason=Not%20A%20Reason"), "unavailable"], [redirectTo("calendar=maybe"), "unavailable"],
      [async () => new Response(null, { status: 303 }), "unavailable"]] as const) {
      gh.api = api; expect(expectLanding(await gCb("?state=s"))).toEqual({ calendar: "error", reason });
    }
    expect([expectLanding(await completeGoogleConnect(gCbReq("?state=s"), UNSET)),
      (await completeGoogleConnect(gCbReq("?state=s"), null)).status]).toEqual([{ calendar: "error", reason: "unavailable" }, 404]);
    gh.api = redirectTo("calendar=confirm", { "x-zs-pending-grant": G_GRANT });
    const staged = await gCb("?state=s&code=c");
    expect([expectLanding(staged), ckVal(staged, GCAL_GRANT), staged.headers.get("location")!.includes("zgg1")])
      .toEqual([{ calendar: "confirm" }, G_GRANT, false]);
    ckAttrs(staged, GCAL_GRANT, APATH, /; Max-Age=600(;|$)/, /; HttpOnly/, /; SameSite=Strict/);
    for (const g of [null, "zgg1.x", `zgs1.${"g".repeat(10)}.${"t".repeat(43)}`]) {
      gh.api = redirectTo("calendar=confirm", g ? { "x-zs-pending-grant": g } : {});
      const ref = await gCb("?state=s&code=c");
      expect(expectLanding(ref), String(g)).toEqual({ calendar: "error", reason: "unavailable" }); noCookies(ref, GCAL_GRANT);
    }

    const { harness: g, jar: gj } = await signedInOwner();
    gj.values.set(GCAL_GRANT, G_GRANT); gj.values.set(CONNECT_COOKIE, KEY);
    const pending = (hd: Record<string, string> = {}) => proxyReq(g, gj, "GET", "v1/calendar/google/pending", undefined, hd);
    const confirm = (gid = sha256(G_GRANT)) => proxyReq(g, gj, "POST", "v1/calendar/google/confirm", { grantId: gid }, { Origin: ORIGIN });
    g.api = okJson({ resourceId: ID, accountEmail: "owner@calendar.test", expiresAt: "2026-10-20T09:10:00.000Z" });
    const shown = await pending();
    expect([shown.status, g.apiCalls.at(-1)!.url, hdr(g.apiCalls.at(-1)!, "x-zs-pending-grant")])
      .toEqual([200, `${API_URL}/v1/calendar/google/pending`, G_GRANT]);
    noCookies(shown, GCAL_GRANT); gj.values.delete(GCAL_GRANT);
    await pending({ "x-zs-pending-grant": G_GRANT }); expect(hdr(g.apiCalls.at(-1)!, "x-zs-pending-grant")).toBeNull();
    gj.values.set(GCAL_GRANT, G_GRANT);
    await proxyReq(g, gj, "GET", "v1/calendar/connections"); expect(hdr(g.apiCalls.at(-1)!, "x-zs-pending-grant")).toBeNull();
    for (const [st, spent] of [[200, true], [404, true], [409, true], [403, true], [502, false], [503, false]] as const) {
      g.api = async () => (st === 200 ? Response.json({ id: ID }) : apiErr(st, "X"));
      const ans = await confirm();
      expect([ans.status, hdr(g.apiCalls.at(-1)!, "x-zs-pending-grant"), ckVal(ans, GCAL_GRANT)], `${st}`)
        .toEqual([st, G_GRANT, spent ? null : undefined]);
    }
    g.api = boomApi; noCookies(await confirm(), GCAL_GRANT);
    g.api = async () => Response.json({ error: { code: "Conflict", message: "x", details: { reason: "grant_changed" } } }, { status: 409 });
    const rep = await confirm(sha256("an older grant"));
    expect([rep.status, sentBody(g.apiCalls.at(-1)!)]).toEqual([409, { grantId: sha256("an older grant") }]); noCookies(rep, GCAL_GRANT);
    g.api = errApi(404, "NotFound"); expect(ckVal(await pending(), GCAL_GRANT)).toBeNull();

    const gDisc = (init: RequestInit, setup: Parameters<typeof discardPendingGrant>[1] = g.setup) =>
      discardPendingGrant(rawReq("/api/calendar/google/pending", init), setup);
    const done = gDisc({ method: "DELETE", headers: { Cookie: gj.header(), ...sameOrigin() } });
    expect([done.status, done.headers.get("cache-control"),
      gDisc({ method: "DELETE", headers: sameOrigin() }).status, gDisc({ method: "DELETE", headers: sameOrigin() }, UNSET).status,
      gDisc({ method: "DELETE", headers: { Cookie: gj.header(),
        ...sameOrigin({ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }) } }).status,
      gDisc({ method: "GET", headers: sameOrigin() }).status, gDisc({ method: "DELETE", headers: sameOrigin() }, null).status])
      .toEqual([204, "no-store", 204, 204, 403, 405, 404]);
    ckCleared(done, APATH, GCAL_GRANT);
    const gOut = await signOut(liveReq("/api/sign-out", "POST", gj, undefined, {}, sameOrigin()), g.setup);
    chkClr(gOut, 204, APATH, GCAL_GRANT, CONNECT_COOKIE);
    const gUnset = await signOut(rawReq("/api/sign-out", {
      method: "POST", headers: { Cookie: `${GCAL_GRANT}=${G_GRANT}; ${CONNECT_COOKIE}=${KEY}`, ...sameOrigin() },
    }), UNSET);
    expect([gUnset.status, [...setCookies(gUnset).keys()].sort()])
      .toEqual([204, [CONNECT_COOKIE, GCAL_GRANT, "zs-connect-attempt", "zs-connect-browser", "zs-connect-grant"].sort()]);
    const again = await signedInOwner(); again.jar.values.set(GCAL_GRANT, G_GRANT); again.jar.values.set(CONNECT_COOKIE, KEY);
    again.harness.api = errApi(401, "Unauthorized");
    expectDropAuth(await proxyReq(again.harness, again.jar, "GET", "v1/calendar/google/pending"), APATH, GCAL_GRANT, CONNECT_COOKIE);
  });
});
