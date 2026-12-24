import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import {
  attemptLimitsFromEnv, clientAddress, createSharedSignInLimiter, DIRECT_ADDRESS,
  limiterApiUrl, resetSignInLimiterReports, signInLimiterFromEnv, } from "../src/lib/server/rate-limit";
import { confirmSignIn, requestSignInLink, signOut } from "../src/lib/server/sign-in";
import { AUTH_COOKIE, PILOT_COOKIE } from "../src/lib/server/supabase";
import { createLiveHarness, linkRequest, ORIGIN, sameOrigin, setCookies, signInThroughLink } from "./helpers/live";
import { LIMITER_SECRET, sharedLimiterStore } from "./helpers/shared-limiter";
import { chunkedBody, chunks, manualTimer, settle } from "./helpers/streams";

const OWNER = "owner@example.com";
const WINDOW_MS = 15 * 60 * 1000;
const LIMITS = { perAddress: 5, global: 30 };
const XFF = (ip: string) => ({ "X-Forwarded-For": ip });
const fresh = (limits: Partial<typeof LIMITS> = {}) => sharedLimiterStore().limiter(limits);
const send = (h: ReturnType<typeof createLiveHarness>, lim: ReturnType<typeof fresh>, email = OWNER, next?: string, hdrs = {}) =>
  requestSignInLink(linkRequest(email, next, hdrs), h.setup, lim);
const open = (h: ReturnType<typeof createLiveHarness>, url: string) => confirmSignIn(new Request(url), h.setup);
const outReq = (cookie: string, hdrs: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/api/sign-out`, { method: "POST", headers: { Cookie: cookie, ...sameOrigin(hdrs) } });
const contacts = (h: ReturnType<typeof createLiveHarness>, cookie: string) =>
  proxyApiRequest(new Request(`${ORIGIN}/api/v1/crm/contacts`, { headers: { Cookie: cookie } }), ["v1", "crm", "contacts"], h.setup);
const admit = (vars: Record<string, string>, rep: (l: string) => void) => signInLimiterFromEnv(vars, rep).admit("203.0.113.1");
const up = (n: number, size: number, end?: "close" | "stall" | "fail") => chunkedBody(chunks(n, size), end);

describe("sign-in link, sign-out, rate limits, settings, and body limits", () => { beforeEach(() => resetSignInLimiterReports());
  afterEach(() => vi.restoreAllMocks());

  it("handles email link, cookies, proxy headers, open redirects, bad requests, and 429 masking", async () => {
    const h = createLiveHarness();
    const ok = await send(h, fresh(), " Owner@Example.com ", "/customers");
    expect([ok.status, ok.headers.get("cache-control")]).toEqual([204, expect.stringMatching(/\bno-store\b/)]);
    const link = new URL(h.gotrue.lastLink(OWNER)!);
    expect([`${link.origin}${link.pathname}`, link.searchParams.get("next")]).toEqual([`${ORIGIN}/auth/confirm`, "/customers"]);
    const h2 = createLiveHarness();
    const unk = await send(h2, fresh(), "nobody@example.com");
    expect([unk.status, await unk.text(), h2.gotrue.lastLink("nobody@example.com")]).toEqual([204, "", null]);
    expect(h2.gotrue.calls.filter((c) => c.path === "/auth/v1/otp")).toHaveLength(1);
    const ch = createLiveHarness(); await send(ch, fresh(), OWNER, "/customers?tab=pipeline");
    const op = await open(ch, ch.gotrue.lastLink(OWNER)!);
    expect([op.status, op.headers.get("location"), op.headers.get("referrer-policy")])
      .toEqual([303, "/customers?tab=pipeline", "no-referrer"]);
    const sess = [...setCookies(op)].filter(([k, c]) => k.startsWith(AUTH_COOKIE) && c.value);
    expect(sess.length).toBeGreaterThan(0);
    for (const [, c] of sess) { expect(c.header).toMatch(/HttpOnly/); expect(c.header).toMatch(/SameSite=Strict/);
      expect(c.header).toMatch(/Path=\//); expect(c.header).not.toMatch(/Secure/);
    }
    expect(ch.store.sessions.size).toBe(1);
    for (const [tp, url, hdrs, want] of [ [false, "https://app.example.com/auth/confirm", {}, true],
      [false, `${ORIGIN}/auth/confirm`, { "X-Forwarded-Proto": "https" }, false],
      [true, `${ORIGIN}/auth/confirm`, { "X-Forwarded-Proto": "https" }, true], ] as const) {
      const th = createLiveHarness({ trustProxy: tp }); await send(th, fresh());
      const l = new URL(th.gotrue.lastLink(OWNER)!);
      const r = await confirmSignIn(new Request(`${url}${l.search}`, { headers: hdrs }), th.setup);
      expect([...setCookies(r).values()].every((c) => /Secure/.test(c.header))).toBe(want);
    }
    const ph = createLiveHarness({ trustProxy: true });
    const phH = { Host: "localhost:3000", "X-Forwarded-Host": "app.example.com",
      "X-Forwarded-Proto": "https", Origin: "https://app.example.com", };
    expect((await send(ph, fresh(), OWNER, "/", phH)).status).toBe(204);
    expect(ph.gotrue.lastLink(OWNER)).toMatch(/^https:\/\/app\.example\.com\/auth\/confirm\?/);
    const uh = createLiveHarness(); await send(uh, fresh(), OWNER, "/calendar");
    const uLink = uh.gotrue.lastLink(OWNER)!;
    expect((await open(uh, uLink)).status).toBe(303);
    const reused = await open(uh, uLink);
    expect([reused.headers.get("location"), setCookies(reused).size]).toEqual(["/sign-in?error=link&next=%2Fcalendar", 0]);
    for (const q of ["token_hash=nope&type=email", "type=email", "token_hash=abc&type=signup", "token_hash=abc"]) {
      expect((await open(uh, `${ORIGIN}/auth/confirm?${q}`)).headers.get("location"), q).toBe("/sign-in?error=link");
    }
    expect(uh.store.sessions.size).toBe(1);
    const rh = createLiveHarness();
    for (const next of [ "//evil.example/", "/\t/evil.example/", "https://evil.example/",
      "/.//evil.example/", "/%2e//evil.example/", "javascript:alert(1)",
    ]) { await send(rh, fresh(), OWNER, next); const l = rh.gotrue.lastLink(OWNER)!;
      expect((await open(rh, l)).headers.get("location")!, next).toMatch(/^\/(?![/\\])/);
      const t = new URL(l); t.searchParams.set("next", next);
      expect((await open(rh, t.href)).headers.get("location"), next).toMatch(/^\/sign-in\?error=link(&next=%2F(?!%2F))?/);
    }
    const bh = createLiveHarness(); const lim = fresh({ perAddress: 100 });
    for (const [req, status] of [ [linkRequest(OWNER, undefined, { Origin: "https://evil.example" }), 403],
      [linkRequest(OWNER, undefined, { "Sec-Fetch-Site": "cross-site" }), 403],
      [linkRequest(OWNER, undefined, { "Content-Type": "text/plain" }), 415], [linkRequest("not-an-email"), 400],
      [new Request(`${ORIGIN}/api/sign-in`, { headers: sameOrigin() }), 405], [linkRequest("\u212Aelvin@example.com"), 400],
      [linkRequest(`${"a".repeat(250)}@example.com`), 400],
    ] as [Request, number][]) expect((await requestSignInLink(req, bh.setup, lim)).status).toBe(status);
    expect([bh.gotrue.calls.length, (await send(bh, lim, " Kelvin@Example.COM ")).status]).toEqual([0, 204]);
    expect(bh.gotrue.calls.filter((c) => c.path === "/auth/v1/otp")).toHaveLength(1);
    expect((await requestSignInLink(linkRequest(OWNER), null, fresh())).status).toBe(404);
    const unset = await requestSignInLink(linkRequest(OWNER), { ok: false, problem: "no key" }, fresh());
    expect([unset.status, await unset.json()]).toEqual([503, { error: "misconfigured" }]);
    expect((await confirmSignIn(new Request(`${ORIGIN}/auth/confirm?token_hash=x&type=email`), null)).headers.get("location")).toBe("/");
    const sh = createLiveHarness(); const store = sharedLimiterStore(); const sLim = store.limiter({ perAddress: 3 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    sh.config.fetch = async () => { throw new TypeError("fetch failed"); };
    expect((await send(sh, sLim)).status).toBe(502);
    sh.config.fetch = async () => Response.json(
      { code: 429, error_code: "over_email_send_rate_limit", msg: "slow down" }, { status: 429 }, );
    const res = await send(sh, sLim);
    expect([res.status, await res.text(), res.headers.get("retry-after"), res.headers.get("cache-control")])
      .toEqual([204, "", null, expect.stringMatching(/\bno-store\b/)]);
    expect([warn.mock.calls.length, /Supabase rate-limited/.test(String(warn.mock.calls[0]?.[0]))]).toEqual([1, true]);
    expect([/example\.com/.test(JSON.stringify(warn.mock.calls)), store.calls.length]).toEqual([false, 2]);
  });

  it("does not end the session of someone who signed in through another tab", async () => {
    const h = createLiveHarness(), jar = await signInThroughLink(h), before = jar.header();
    const from = (openedFor: string) => signOut(outReq(jar.header(), { "X-ZS-Opened-For": openedFor }), h.setup);
    for (const other of [`${randomUUID()}/${h.owner.id}`, `${h.tenantId}/${randomUUID()}`]) {
      const res = await from(other);
      expect([res.status, (await res.json()).error.details, jar.apply(res).header()]).toEqual([401, { reason: "other_sign_in" }, before]);
    }
    expect((await contacts(h, before)).status).toBe(200);
    expect([(await from(`${h.tenantId}/${h.owner.id}`)).status, h.store.sessions.size]).toEqual([204, 0]);
  });

  it("handles sign-out isolation, replay rejection, outage retry, and retired/connect cookies", async () => {
    const h = createLiveHarness();
    const [phone, laptop] = [await signInThroughLink(h), await signInThroughLink(h)];
    const stolen = phone.header();
    expect(h.store.sessions.size).toBe(2);
    const out = await signOut(outReq(stolen), h.setup);
    expect([out.status, h.store.sessions.size, phone.apply(out).values.size]).toEqual([204, 1, 0]);
    expect([(await contacts(h, stolen)).status, (await contacts(h, laptop.header())).status]).toEqual([401, 200]);
    const ok = h.config.fetch!;
    h.config.fetch = async (i, init) => {
      if (String(i instanceof Request ? i.url : i).includes("/logout")) throw new TypeError("fetch failed");
      return ok(i, init);
    };
    const held = [...laptop.values.keys()].sort();
    const fail = await signOut(outReq(laptop.header()), h.setup);
    expect([fail.status, [...laptop.apply(fail).values.keys()].sort(), h.store.sessions.size]).toEqual([502, held, 1]);
    h.config.fetch = ok;
    const retry = await signOut(outReq(laptop.header()), h.setup);
    expect([retry.status, h.store.sessions.size, laptop.apply(retry).values.size]).toEqual([204, 0, 0]);
    const pilot = await signOut(outReq(`${PILOT_COOKIE}=v1.1.a.b`), h.setup);
    expect([pilot.status, setCookies(pilot).get(PILOT_COOKIE)?.value]).toEqual([204, null]);
    const unset = await signOut(outReq(`${AUTH_COOKIE}.0=x; ${PILOT_COOKIE}=y`), { ok: false, problem: "unset" });
    expect([unset.status, await unset.json(), setCookies(unset).size]).toEqual([503, { error: "sign_out_unavailable" }, 0]);
    expect((await signOut(outReq(`${AUTH_COOKIE}=x`), null)).status).toBe(503);
    const pOnly = await signOut(outReq(`${PILOT_COOKIE}=y`), { ok: false, problem: "unset" });
    expect([pOnly.status, [...setCookies(pOnly).keys()].sort()])
      .toEqual([204, [PILOT_COOKIE, "zs-connect-attempt", "zs-connect-browser", "zs-connect-grant"].sort()]);
    expect([(await signOut(outReq(""), null)).status, (await signOut(outReq("", { Origin: "https://evil.example" }), h.setup)).status])
      .toEqual([204, 403]);
  });

  it("enforces rate limits, abort signal, fail-closed outages, env settings, and streaming body limits", async () => {
    const h = createLiveHarness({ trustProxy: true });
    const store = sharedLimiterStore(); const lim = store.limiter();
    const from = (ip: string, l = lim, e = OWNER) => send(h, l, e, "/", XFF(ip)).then((r) => r.status);
    for (let i = 0; i < LIMITS.perAddress; i += 1) expect(await from("203.0.113.7")).toBe(204);
    const cap = await send(h, lim, OWNER, "/", XFF("203.0.113.7"));
    expect([cap.status, Number(cap.headers.get("retry-after")), await from("198.51.100.4")]).toEqual([429, 900, 204]);
    store.now += WINDOW_MS + 1000; expect(await from("203.0.113.7")).toBe(204);
    const gLim = fresh();
    for (let i = 0; i < LIMITS.global; i += 1) expect(await from(`192.0.2.${i}`, gLim, `x${i}@example.com`)).toBe(204);
    expect(await from("192.0.2.250", gLim)).toBe(429);
    const bLim = fresh({ perAddress: 2 });
    const garbled = new Request(`${ORIGIN}/api/sign-in`, {
      method: "POST", body: "{", headers: { "Content-Type": "application/json", ...sameOrigin(), ...XFF("203.0.113.8") }, });
    expect([(await requestSignInLink(garbled, h.setup, bLim)).status, await from("203.0.113.8", bLim), await from("203.0.113.8", bLim)])
      .toEqual([400, 204, 429]);
    const rLim = fresh();
    const race = await Promise.all(Array.from({ length: 40 }, () => send(h, rLim).then((r) => r.status)));
    expect(race.filter((s) => s !== 429)).toHaveLength(LIMITS.perAddress);
    const sh = sharedLimiterStore(); const inst = [sh.limiter(), sh.limiter()];
    const multi = await Promise.all(Array.from({ length: 7 }, (_, i) => from("203.0.113.50", inst[i % 2]!, `p${i}@example.com`)));
    expect([multi.filter((s) => s === 204).length, multi.filter((s) => s === 429).length]).toEqual([5, 2]);
    expect(await Promise.all(Array.from({ length: 8 }, (_, i) => from(`198.51.100.${i + 1}`, inst[i % 2]!)))).toEqual(Array(8).fill(204));
    const pStore = sharedLimiterStore(); const pLim = pStore.limiter();
    expect((await send(h, pLim, "Nobody@Example.com", "/", XFF("192.0.2.9"))).status).toBe(204);
    expect(pStore.calls.map((c) => c.body)).toEqual([{ address: "192.0.2.9", perAddress: 5, global: 30 }]);
    expect(JSON.stringify(pStore.calls.map((c) => c.body))).not.toMatch(/nobody|example\.com/i);
    const one = pStore.limiter({ perAddress: 1 });
    expect((await send(h, one, "nobody@example.com", "/", XFF("192.0.2.10"))).status).toBe(204);
    const ref = await send(h, one, OWNER, "/", XFF("192.0.2.10"));
    expect([ref.status, await ref.json(), Number(ref.headers.get("retry-after"))]).toEqual([429, { error: "rate_limited" }, 900]);
    for (const a of ["", "9".repeat(65), DIRECT_ADDRESS, "8".repeat(64)]) expect(await from(a, pLim)).toBe(204);
    expect(pStore.calls.slice(-4).map((c) => (c.body as { address: string }).address))
      .toEqual([DIRECT_ADDRESS, DIRECT_ADDRESS, DIRECT_ADDRESS, "8".repeat(64)]);
    const ac = new AbortController();
    const hang = createSharedSignInLimiter({ apiUrl: "http://api.internal:8787", secret: LIMITER_SECRET, limits: LIMITS,
      fetch: ((_u: RequestInfo | URL, i?: RequestInit) => new Promise<Response>((_, rej) =>
        i?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))) as typeof fetch, });
    const beforeAbort = h.gotrue.calls.length;
    const pend = requestSignInLink(new Request(linkRequest(OWNER), { signal: ac.signal }), h.setup, hang);
    ac.abort(); expect([(await pend).status, h.gotrue.calls.length]).toEqual([502, beforeAbort]);
    const live = new AbortController(); await pStore.limiter().admit("192.0.2.1", live.signal);
    const sig = pStore.calls.at(-1)!.signal!; expect(sig.aborted).toBe(false);
    live.abort(); expect(sig.aborted).toBe(true);
    pStore.outage = "down"; expect((await send(h, pStore.limiter())).status).toBe(502);
    pStore.outage = "unreachable"; expect((await send(h, pStore.limiter())).status).toBe(502);
    pStore.outage = null;
    const uncfg = await send(h, pStore.limiter({}, null));
    expect([uncfg.status, await uncfg.json()]).toEqual([502, { error: "unavailable" }]);
    const wrong = createSharedSignInLimiter({
      apiUrl: "http://api.internal:8787", secret: "w".repeat(40), limits: LIMITS, fetch: pStore.fetch, });
    expect([(await send(h, wrong)).status, h.gotrue.calls.length, (await send(h, pStore.limiter())).status])
      .toEqual([502, beforeAbort, 204]);
    const ip = (v: string) => linkRequest("a@example.com", "/", XFF(v));
    expect([clientAddress(ip("1.2.3.4, 203.0.113.9"), true), clientAddress(ip("1.2.3.4, 203.0.113.9"), false), clientAddress(ip(""), true)])
      .toEqual(["203.0.113.9", DIRECT_ADDRESS, DIRECT_ADDRESS]);
    expect([ LIMITER_SECRET.length >= 32, attemptLimitsFromEnv({}),
      attemptLimitsFromEnv({ DASHBOARD_SIGN_IN_PER_ADDRESS: "50", DASHBOARD_SIGN_IN_GLOBAL: "200" }),
      attemptLimitsFromEnv({ DASHBOARD_SIGN_IN_PER_ADDRESS: "0", DASHBOARD_SIGN_IN_GLOBAL: "lots" }),
    ]).toEqual([true, LIMITS, { perAddress: 50, global: 200 }, LIMITS]);

    const secret = ["dash", "limiter", "d".repeat(32)].join("-");
    const good = { ZS_API_URL: "https://api.example.com/", DASHBOARD_SIGN_IN_LIMITER_SECRET: secret };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const lines: string[] = []; const rep = (l: string) => lines.push(l);
    for (const vars of [ { ZS_API_URL: good.ZS_API_URL }, { ...good, DASHBOARD_SIGN_IN_LIMITER_SECRET: "short" },
      { ...good, DASHBOARD_SIGN_IN_LIMITER_SECRET: `${secret} ${secret}` }, { ZS_API_URL: good.ZS_API_URL },
    ]) expect(await admit(vars, rep)).toEqual({ ok: false, unavailable: true });
    expect([lines.length, lines.join("\n").includes(secret), fetchSpy.mock.calls.length]).toEqual([3, false, 0]);
    expect(lines[0]).toMatch(/DASHBOARD_SIGN_IN_LIMITER_SECRET is not set.*SIGN_IN_LIMITER_SECRET on the API/);
    expect([/at least 32/.test(lines[1]!), /whitespace/.test(lines[2]!)]).toEqual([true, true]);
    const okL: string[] = [];
    expect([await admit({ ...good, DASHBOARD_SIGN_IN_LIMITER_SECRET: `${secret}\n` }, (l) => okL.push(l)), okL])
      .toEqual([{ ok: true }, []]);
    expect([String(fetchSpy.mock.calls[0]![0]), new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")])
      .toEqual(["https://api.example.com/public/v1/sign-in/admit", `Bearer ${secret}`]);
    fetchSpy.mockClear(); const urlL: string[] = [];
    for (const u of [ "http://api.example.com", "http://10.0.0.5:8787", "http://127.0.0.1.evil.example",
      "ftp://api.example.com", "not a url", "",
    ]) expect(await admit({ ...good, ZS_API_URL: u }, (l) => urlL.push(l)), u).toEqual({ ok: false, unavailable: true });
    expect([urlL.length, fetchSpy.mock.calls.length]).toEqual([4, 0]);
    expect(limiterApiUrl("http://api.example.com")).toEqual({ problem: expect.stringMatching(/https/) });
    for (const u of ["http://localhost:8787", "http://127.0.0.1:8787/", "http://[::1]:8787", "https://api.example.com"]) {
      expect(limiterApiUrl(u), u).toHaveProperty("url");
    }
    expect(limiterApiUrl("http://127.0.0.1:8787/")).toEqual({ url: "http://127.0.0.1:8787" });
    expect([await admit({ ...good, ZS_API_URL: "http://127.0.0.1:8787" }, rep), fetchSpy.mock.calls.length]).toEqual([{ ok: true }, 1]);

    const bh = createLiveHarness();
    const streamed = (body: ReadableStream<Uint8Array>, hdrs: Record<string, string> = {}) => new Request(`${ORIGIN}/api/sign-in`, {
        method: "POST", body, duplex: "half", headers: { "Content-Type": "application/json", ...sameOrigin(), ...hdrs },
      } as RequestInit);
    const overLim = fresh({ perAddress: 1 }); const over = up(64, 512);
    const r413 = await requestSignInLink(streamed(over.stream), bh.setup, overLim);
    expect([r413.status, await r413.json(), over.state.cancelled, over.state.served, bh.gotrue.calls.length])
      .toEqual([413, { error: "too_large" }, true, 5, 0]);
    expect((await send(bh, overLim)).status).toBe(429);
    const dec = up(64, 512);
    expect([(await requestSignInLink(streamed(dec.stream, { "Content-Length": "32768" }), bh.setup, fresh())).status, dec.state.pulls])
      .toEqual([413, 0]);
    const pLim2 = fresh({ perAddress: 3 });
    const st = Array.from({ length: 5 }, () => up(0, 0, "stall"));
    const tm = st.map(() => manualTimer());
    const pd = st.map(({ stream }, i) => requestSignInLink(streamed(stream), bh.setup, pLim2, { timer: tm[i]!.start }));
    await settle(); expect(st.map(({ state }) => state.pulls > 0)).toEqual([true, true, true, false, false]);
    for (const { timer } of tm) timer.fire();
    expect((await Promise.all(pd)).map((r) => r.status)).toEqual([408, 408, 408, 429, 429]);
    expect(st.slice(0, 3).every(({ state }) => state.cancelled)).toBe(true);
    const tLim = fresh({ perAddress: 100 }); const { timer, start } = manualTimer();
    const slow = requestSignInLink(streamed(up(1, 10, "stall").stream), bh.setup, tLim, { timer: start });
    await settle(); timer.fire(); const late = await slow;
    expect([late.status, await late.json(), timer.started]).toEqual([408, { error: "timeout" }, [10_000]]);
    const broken = await requestSignInLink(streamed(up(1, 10, "fail").stream), bh.setup, tLim);
    expect([broken.status, await broken.json(), bh.gotrue.calls.length]).toEqual([400, { error: "bad_request" }, 0]);
  });
});
