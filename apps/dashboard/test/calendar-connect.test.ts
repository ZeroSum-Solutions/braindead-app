// google-calendar.md G-1, G-2, C-5: Google Calendar connect flow binding and staged grant.
import { describe, expect, it } from "vitest";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import { CONNECT_COOKIE, GRANT_COOKIE, completeGoogleConnect, discardPendingGrant } from "../src/lib/server/calendar-connect";
import { signOut } from "../src/lib/server/sign-in";
import { AUTH_COOKIE } from "../src/lib/server/supabase";
import {
  apiErr, ckAttrs, ckCleared, expectLanding, noCookies, redirectTo, sentBody, sentHeaders, sha256, signedInOwner,
} from "./dashboard-kit";
import { API_URL, createLiveHarness, ORIGIN, sameOrigin, setCookies, signInThroughLink, type UpstreamCall } from "./helpers/live";

const CONNECT = ["v1", "calendar", "google", "connect"], RESOURCE = "6f1d2b6e-8a4b-4c1e-9d55-0d6c1f2a3b4c";
const AUTH_URL = "https://accounts.google.test/o/oauth2/v2/auth?state=s", GRANT = `zgg1.${"g".repeat(120)}.${"t".repeat(43)}`;
const KEY = "k".repeat(43), APATH = /; Path=\/api(;|$)/;
const sentGrant = (call: UpstreamCall) => sentHeaders(call).get("x-zs-pending-grant");
const req = (path: string, init: RequestInit) => new Request(`${ORIGIN}${path}`, init);

async function owner() {
  const { harness, jar } = await signedInOwner();
  const start = (body: unknown, cookie = jar.header(), extra: Record<string, string> = {}, setup = harness.setup) =>
    proxyApiRequest(req("/api/v1/calendar/google/connect", {
      method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { Cookie: cookie, "Content-Type": "application/json", "Idempotency-Key": "k-1", Origin: ORIGIN, ...extra },
    }), CONNECT, setup);
  harness.api = async () => Response.json({ authorizeUrl: AUTH_URL });
  return { harness, jar, start };
}

describe("Google Calendar connect and staged grant", () => {
  it("stores key cookie, hashes binding, isolates browsers, validates body/https, and skips other routes", async () => {
    const { harness: h, jar, start } = await owner();
    const res = await start({ resourceId: RESOURCE, browserBinding: "spoof" });
    expect([res.status, await res.json()]).toEqual([200, { authorizeUrl: AUTH_URL }]);
    const key = setCookies(res).get(CONNECT_COOKIE)!.value!;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ckAttrs(res, CONNECT_COOKIE, APATH, /; Max-Age=600(;|$)/, /; HttpOnly/, /; SameSite=Lax/)).not.toMatch(/; Secure/);
    const s = h.apiCalls.at(-1)!;
    expect([s.url, sentHeaders(s).get("idempotency-key"), sentBody(s)])
      .toEqual([`${API_URL}/v1/calendar/google/connect`, "k-1", { resourceId: RESOURCE, browserBinding: sha256(key) }]);
    expect(JSON.stringify(s.init)).not.toContain(key);
    jar.apply(res);
    expect(setCookies(await start({ resourceId: RESOURCE })).get(CONNECT_COOKIE)!.value).toBe(key);
    expect(sentBody(h.apiCalls.at(-1)!).browserBinding).toBe(sha256(key));
    expect(setCookies(await start({ resourceId: RESOURCE }, (await signInThroughLink(h)).header())).get(CONNECT_COOKIE)!.value)
      .not.toBe(key);

    const fresh = setCookies(await start({ resourceId: RESOURCE }, `${jar.header()}; ${CONNECT_COOKIE}=short`)).get(CONNECT_COOKIE)!.value!;
    expect([/^[A-Za-z0-9_-]{43}$/.test(fresh), sentBody(h.apiCalls.at(-1)!).browserBinding]).toEqual([true, sha256(fresh)]);
    const https = { ok: true as const, config: { ...h.config, trustProxy: true } };
    ckAttrs(await start({ resourceId: RESOURCE }, jar.header(), { "X-Forwarded-Proto": "https" }, https), CONNECT_COOKIE, /; Secure/);
    for (const [st, code] of [[403, "Forbidden"], [404, "NotFound"], [409, "Conflict"]] as const) {
      h.api = async () => apiErr(st, code);
      const r = await start({ resourceId: RESOURCE }); expect(r.status).toBe(st); noCookies(r, CONNECT_COOKIE);
    }
    h.apiCalls.length = 0;
    for (const body of ["[]", "null", "\"x\"", "{"]) {
      const r = await start(body); expect(r.status, body).toBe(400); noCookies(r, CONNECT_COOKIE);
    }
    expect(h.apiCalls).toHaveLength(0);
    h.api = async () => Response.json({ actionId: RESOURCE, result: {} });
    const disc = await proxyApiRequest(req(`/api/v1/calendar/connections/${RESOURCE}/disconnect`, {
      method: "POST", body: "{}",
      headers: { Cookie: jar.header(), "Content-Type": "application/json", "Idempotency-Key": "k-3", Origin: ORIGIN },
    }), ["v1", "calendar", "connections", RESOURCE, "disconnect"], h.setup);
    expect([disc.status, sentBody(h.apiCalls.at(-1)!)]).toEqual([200, {}]); noCookies(disc, CONNECT_COOKIE);
    const list = await proxyApiRequest(req("/api/v1/calendar/connections", { headers: { Cookie: jar.header() } }),
      ["v1", "calendar", "connections"], h.setup);
    expect([list.status, h.apiCalls.at(-1)!.url]).toEqual([200, `${API_URL}/v1/calendar/connections`]);
  });

  it("handles callback params/errors, stages Strict grants, and runs pending/confirm/discard/sign-out/401", async () => {
    const h = createLiveHarness();
    const cbReq = (q: string, c: string | null = `${CONNECT_COOKIE}=${KEY}`) =>
      req(`/api/calendar/google/callback${q}`, { headers: c === null ? {} : { Cookie: c } });
    const cb = (q: string, c?: string | null) => completeGoogleConnect(cbReq(q, c), h.setup);
    h.api = redirectTo("calendar=connected");
    expect(expectLanding(await cb("?state=zgs1.a.b&code=4%2Fc&scope=x&iss=y&error=z"))).toEqual({ calendar: "connected" });
    const sent = h.apiCalls.at(-1)!, u = new URL(sent.url), sh = sentHeaders(sent);
    expect([`${u.origin}${u.pathname}`, Object.fromEntries(u.searchParams), sent.init.redirect, sh.get("x-zs-browser-key"),
      sh.get("cookie"), sh.get("authorization")])
      .toEqual([`${API_URL}/oauth/google/callback`, { state: "zgs1.a.b", code: "4/c", error: "z" }, "manual", KEY, null, null]);
    h.api = redirectTo("calendar=error&reason=browser_mismatch");
    for (const c of [null, `${CONNECT_COOKIE}=short`, `other=${KEY}`]) {
      expect(expectLanding(await cb("?state=s&code=c", c))).toEqual({ calendar: "error", reason: "browser_mismatch" });
      expect(sentHeaders(h.apiCalls.at(-1)!).has("x-zs-browser-key")).toBe(false);
    }
    h.api = async () => apiErr(400, "ValidationFailed");
    expect(expectLanding(await cb("?state=s"))).toEqual({ calendar: "error", reason: "invalid_state" });
    for (const api of [async () => apiErr(404, "NotFound"), async () => new Response("down", { status: 503 }),
      async () => { throw new TypeError("fetch failed"); }, redirectTo("calendar=error&reason=Not%20A%20Reason"),
      redirectTo("calendar=maybe"), async () => new Response(null, { status: 303 })]) {
      h.api = api; expect(expectLanding(await cb("?state=s"))).toEqual({ calendar: "error", reason: "unavailable" });
    }
    expect(expectLanding(await completeGoogleConnect(cbReq("?state=s"), { ok: false, problem: "unset" })))
      .toEqual({ calendar: "error", reason: "unavailable" });
    expect((await completeGoogleConnect(cbReq("?state=s"), null)).status).toBe(404);
    h.api = redirectTo("calendar=confirm", { "x-zs-pending-grant": GRANT });
    const staged = await cb("?state=s&code=c");
    expect([expectLanding(staged), setCookies(staged).get(GRANT_COOKIE)!.value]).toEqual([{ calendar: "confirm" }, GRANT]);
    expect(staged.headers.get("location")).not.toContain("zgg1");
    ckAttrs(staged, GRANT_COOKIE, APATH, /; Max-Age=600(;|$)/, /; HttpOnly/, /; SameSite=Strict/);
    for (const g of [null, "zgg1.x", `zgs1.${"g".repeat(10)}.${"t".repeat(43)}`]) {
      h.api = redirectTo("calendar=confirm", g ? { "x-zs-pending-grant": g } : {});
      const ref = await cb("?state=s&code=c");
      expect(expectLanding(ref), String(g)).toEqual({ calendar: "error", reason: "unavailable" }); noCookies(ref, GRANT_COOKIE);
    }

    const { harness: g, jar } = await signedInOwner();
    jar.values.set(GRANT_COOKIE, GRANT); jar.values.set(CONNECT_COOKIE, KEY);
    const pending = (c = jar.header(), hdr: Record<string, string> = {}) => proxyApiRequest(
      req("/api/v1/calendar/google/pending", { headers: { Cookie: c, ...hdr } }), ["v1", "calendar", "google", "pending"], g.setup);
    const confirm = (gid = sha256(GRANT)) => proxyApiRequest(req("/api/v1/calendar/google/confirm", {
      method: "POST", body: JSON.stringify({ grantId: gid }),
      headers: { Cookie: jar.header(), "Content-Type": "application/json", Origin: ORIGIN },
    }), ["v1", "calendar", "google", "confirm"], g.setup);
    g.api = async () => Response.json({ resourceId: RESOURCE, accountEmail: "owner@calendar.test", expiresAt: "2026-10-20T09:10:00.000Z" });
    const shown = await pending();
    expect([shown.status, g.apiCalls.at(-1)!.url, sentGrant(g.apiCalls.at(-1)!)])
      .toEqual([200, `${API_URL}/v1/calendar/google/pending`, GRANT]);
    noCookies(shown, GRANT_COOKIE); jar.values.delete(GRANT_COOKIE);
    await pending(jar.header(), { "x-zs-pending-grant": GRANT }); expect(sentGrant(g.apiCalls.at(-1)!)).toBeNull();
    jar.values.set(GRANT_COOKIE, GRANT);
    await proxyApiRequest(req("/api/v1/calendar/connections", { headers: { Cookie: jar.header() } }),
      ["v1", "calendar", "connections"], g.setup);
    expect(sentGrant(g.apiCalls.at(-1)!)).toBeNull();
    for (const [st, spent] of [[200, true], [404, true], [409, true], [403, true], [502, false], [503, false]] as const) {
      g.api = async () => (st === 200 ? Response.json({ id: RESOURCE }) : apiErr(st, "X"));
      const ans = await confirm();
      expect([ans.status, sentGrant(g.apiCalls.at(-1)!), setCookies(ans).get(GRANT_COOKIE)?.value], `${st}`)
        .toEqual([st, GRANT, spent ? null : undefined]);
    }
    g.api = async () => { throw new TypeError("fetch failed"); }; noCookies(await confirm(), GRANT_COOKIE);
    g.api = async () => Response.json({ error: { code: "Conflict", message: "x", details: { reason: "grant_changed" } } }, { status: 409 });
    const rep = await confirm(sha256("an older grant"));
    expect([rep.status, sentBody(g.apiCalls.at(-1)!)]).toEqual([409, { grantId: sha256("an older grant") }]); noCookies(rep, GRANT_COOKIE);
    g.api = async () => apiErr(404, "NotFound"); expect(setCookies(await pending()).get(GRANT_COOKIE)?.value).toBeNull();

    const disc = (init: RequestInit, setup: Parameters<typeof discardPendingGrant>[1] = g.setup) =>
      discardPendingGrant(req("/api/calendar/google/pending", init), setup);
    const done = disc({ method: "DELETE", headers: { Cookie: jar.header(), ...sameOrigin() } });
    expect([done.status, done.headers.get("cache-control")]).toEqual([204, "no-store"]); ckCleared(done, APATH, GRANT_COOKIE);
    expect([disc({ method: "DELETE", headers: sameOrigin() }).status,
      disc({ method: "DELETE", headers: sameOrigin() }, { ok: false, problem: "unset" }).status,
      disc({ method: "DELETE", headers: { Cookie: jar.header(),
        ...sameOrigin({ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }) } }).status,
      disc({ method: "GET", headers: sameOrigin() }).status, disc({ method: "DELETE", headers: sameOrigin() }, null).status])
      .toEqual([204, 204, 403, 405, 404]);
    const out = await signOut(req("/api/sign-out", { method: "POST", headers: { Cookie: jar.header(), ...sameOrigin() } }), g.setup);
    expect(out.status).toBe(204); ckCleared(out, APATH, GRANT_COOKIE, CONNECT_COOKIE);
    const unset = await signOut(req("/api/sign-out", {
      method: "POST", headers: { Cookie: `${GRANT_COOKIE}=${GRANT}; ${CONNECT_COOKIE}=${KEY}`, ...sameOrigin() },
    }), { ok: false, problem: "unset" });
    expect([unset.status, [...setCookies(unset).keys()].sort()])
      .toEqual([204, [CONNECT_COOKIE, GRANT_COOKIE, "zs-connect-attempt", "zs-connect-browser", "zs-connect-grant"].sort()]);
    const again = await signedInOwner(); again.jar.values.set(GRANT_COOKIE, GRANT); again.jar.values.set(CONNECT_COOKIE, KEY);
    again.harness.api = async () => apiErr(401, "Unauthorized");
    const refused = await proxyApiRequest(req("/api/v1/calendar/google/pending", { headers: { Cookie: again.jar.header() } }),
      ["v1", "calendar", "google", "pending"], again.harness.setup);
    expect([refused.status, setCookies(refused).get(GRANT_COOKIE)?.value, setCookies(refused).get(CONNECT_COOKIE)?.value])
      .toEqual([401, null, null]);
    expect([...setCookies(refused).keys()].some((n) => n.startsWith(AUTH_COOKIE))).toBe(true);
  });
});
