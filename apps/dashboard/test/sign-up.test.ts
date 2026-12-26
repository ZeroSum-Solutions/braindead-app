// Public sign-up in the dashboard (docs/requirements/sign-up.md SU-1, SU-9, SU-11).
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSignInLimiterReports } from "../src/lib/server/rate-limit";
import { sessionForRequest } from "../src/lib/server/session";
import { confirmSignIn, requestSignInLink, requestSignUpLink, signOut } from "../src/lib/server/sign-in";
import { finishSignUp, hasWorkspace, signUpFromEnv, type SignUp } from "../src/lib/server/sign-up";
import { AUTH_COOKIE } from "../src/lib/server/supabase";
import { ANON_KEY, forwardedClaims, Jar, linkRequest, ORIGIN, sameOrigin, signInThroughLink } from "./helpers/live";
import { LIMITER_SECRET, sharedLimiterStore } from "./helpers/shared-limiter";
import { createSignUpHarness, SIGN_UP, type SignUpHarness } from "./helpers/sign-up-api";

const NEW = "new.owner@example.com", START = "/public/v1/sign-up/start", COMPLETE = "/public/v1/sign-up/complete";
const status = (code: number, headers: Record<string, string> = {}) => () => new Response(null, { status: code, headers });
const unreachable = (): Response => { throw new TypeError("fetch failed"); };
const ask = (h: SignUpHarness, email = NEW, next?: string, headers = {}) =>
  requestSignUpLink(linkRequest(email, next, headers, `${ORIGIN}/api/sign-up`), h.setup, SIGN_UP);
const open = (h: SignUpHarness, email = NEW) => confirmSignIn(new Request(h.gotrue.lastLink(email)!), h.setup);
const session = (h: SignUpHarness, jar: Jar, signUp: SignUp | null = SIGN_UP) =>
  sessionForRequest(new Request(`${ORIGIN}/api/session`, { headers: { Cookie: jar.header() } }), h.setup, signUp);
const finish = (h: SignUpHarness, jar: Jar, headers = {}, signUp: SignUp | null = SIGN_UP) =>
  finishSignUp(new Request(`${ORIGIN}/api/sign-up/finish`,
    { method: "POST", headers: { Cookie: jar.header(), ...sameOrigin(headers),
      "X-ZS-Sign-Up-User": h.users.find((u) => u.email === NEW)!.id } }), h.setup, signUp);
const body = async (res: Response) => [res.status, await res.json()] as [number, unknown];
const otps = (h: SignUpHarness) => h.gotrue.calls.filter((c) => c.path === "/auth/v1/otp").length;
/** Replaces what one path of Supabase Auth answers; every other call goes on as before. */
function replaceAuth(h: SignUpHarness, path: string, answer: (body: unknown) => Response) {
  const send = h.config.fetch!;
  h.config.fetch = async (input, init) => new URL(input instanceof Request ? input.url : String(input)).pathname === path
    ? answer(JSON.parse(String(init?.body))) : send(input, init);
  return () => { h.config.fetch = send; };
}
const authError = (code: number, error_code: string, msg = "no") => () => Response.json({ code, error_code, msg }, { status: code });
/** A new person whose link worked: a session without a tenant claim. */
async function confirmed() {
  const h = createSignUpHarness();
  await ask(h, NEW, "/customers");
  const opened = await open(h), jar = new Jar().apply(opened), before = h.paths();
  h.apiCalls.length = 0;
  return { h, jar, opened, before, user: h.users.find((u) => u.email === NEW)! };
}

beforeEach(() => resetSignInLimiterReports());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("asking to sign up", () => {
  it("asks the API first, then emails a link, with the same answer for a new and a known address", async () => {
    const h = createSignUpHarness({ trustProxy: true });
    for (const email of [` ${NEW.toUpperCase()} `, h.owner.email]) {
      const res = await ask(h, email, "/customers", { "X-Forwarded-For": "198.51.100.9, 203.0.113.7" });
      expect([res.status, await res.text(), res.headers.get("cache-control")]).toEqual([204, "", expect.stringMatching(/\bno-store\b/)]);
    }
    expect(h.apiCalls.map((c) => [new URL(c.url).pathname, c.init.method, JSON.parse(String(c.init.body))])).toEqual([
      [START, "POST", { address: "203.0.113.7", email: NEW }], [START, "POST", { address: "203.0.113.7", email: h.owner.email }]]);
    expect(new Headers(h.apiCalls[0]!.init.headers).get("authorization")).toBe(`Bearer ${LIMITER_SECRET}`);
    const link = new URL(h.gotrue.lastLink(NEW)!);
    expect([`${link.origin}${link.pathname}`, link.searchParams.get("next")]).toEqual([`${ORIGIN}/auth/confirm`, "/customers"]);
  });

  it("says a limit or an outage as such, and sends no link then", async () => {
    const h = createSignUpHarness();
    for (const [start, code, error, retry] of [
      [status(429, { "Retry-After": "1800" }), 429, "rate_limited", "1800"], [status(429), 429, "rate_limited", "3600"],
      [status(429, { "Retry-After": "1.5" }), 429, "rate_limited", "3600"],
      [status(503), 502, "unavailable", null], [status(401), 502, "unavailable", null], [status(404), 502, "unavailable", null],
      [status(200), 502, "unavailable", null], [unreachable, 502, "unavailable", null], [status(400), 400, "invalid_email", null],
    ] as const) {
      h.answer = { start };
      const res = await ask(h);
      expect([...(await body(res)), res.headers.get("retry-after")]).toEqual([code, { error }, retry]);
    }
    h.answer = {}; h.apiCalls.length = 0;
    const closed = await requestSignUpLink(linkRequest(NEW), h.setup, { secret: null });
    expect([...(await body(closed)), h.apiCalls.length, otps(h)]).toEqual([502, { error: "unavailable" }, 0, 0]);
  });

  it("never says that a link went out when Supabase did not send it", async () => {
    const h = createSignUpHarness(), warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [answer, code, error, retry] of [
      [authError(429, "over_email_send_rate_limit", "email rate limit exceeded"), 429, "rate_limited", "900"],
      [authError(400, "email_address_not_authorized", `Email address "${NEW}" cannot be used`), 502, "unavailable", null], [authError(403, "user_banned"), 502, "unavailable", null],
      [authError(422, "otp_disabled"), 502, "unavailable", null], [authError(500, "unexpected_failure"), 502, "unavailable", null],
      [unreachable, 502, "unavailable", null],
    ] as const) {
      const restore = replaceAuth(h, "/auth/v1/otp", (sent) => { expect(sent).toMatchObject({ email: NEW, create_user: false }); return answer(); });
      const res = await ask(h);
      expect([...(await body(res)), res.headers.get("retry-after")]).toEqual([code, { error }, retry]);
      restore();
    }
    expect([warn.mock.calls.length, JSON.stringify(warn.mock.calls).includes("@")]).toEqual([6, false]);
  });

  it("does not tell who has an account when a sign-in for the address came first", async () => {
    const h = createSignUpHarness(), store = sharedLimiterStore(), linked = new Set<string>();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // As Supabase does it: no link for an unknown address, and one a minute for a known one.
    replaceAuth(h, "/auth/v1/otp", (sent) => {
      const { email } = sent as { email: string };
      if (!h.users.some((u) => u.email === email)) return authError(422, "otp_disabled")();
      if (linked.has(email)) return authError(429, "over_email_send_rate_limit", "For security purposes, you can only request this after 43 seconds.")();
      linked.add(email);
      return Response.json({});
    });
    for (const email of [h.owner.email, NEW]) {
      expect((await requestSignInLink(linkRequest(email), h.setup, store.limiter())).status).toBe(204);
      const res = await ask(h, email);
      expect([res.status, await res.text(), res.headers.get("retry-after"), linked.has(email)], email).toEqual([204, "", null, true]);
    }
  });

  it("counts every caller as one while no proxy is trusted, whatever address they claim", async () => {
    const h = createSignUpHarness();
    await ask(h, NEW, undefined, { "X-Forwarded-For": "203.0.113.7" });
    expect(String(h.apiCalls[0]!.init.body)).not.toContain("203.0.113.7");
  });

  it("answers 404 while it is off, and refuses other sites, other bodies and bad addresses before any call", async () => {
    const h = createSignUpHarness();
    expect((await requestSignUpLink(linkRequest(NEW), h.setup, null)).status).toBe(404);
    expect((await requestSignUpLink(linkRequest(NEW), null, SIGN_UP)).status).toBe(404);
    expect((await requestSignUpLink(linkRequest(NEW), { ok: false, problem: "no key" }, SIGN_UP)).status).toBe(503);
    for (const [headers, email, code] of [[{ Origin: "https://evil.example" }, NEW, 403], [{ "Sec-Fetch-Site": "cross-site" }, NEW, 403],
      [{ "Content-Type": "text/plain" }, NEW, 415], [{}, "not-an-email", 400], [{}, `${"a".repeat(3000)}@example.com`, 413]] as const) {
      expect((await ask(h, email, undefined, headers)).status).toBe(code);
    }
    expect([h.apiCalls.length, h.gotrue.calls.length]).toEqual([0, 0]);
  });

  it("does not charge the sign-in limiter, and leaves a sign-in as it was", async () => {
    const h = createSignUpHarness(), store = sharedLimiterStore(), direct = vi.spyOn(globalThis, "fetch");
    await ask(h);
    expect([h.paths(), direct.mock.calls.length]).toEqual([[START], 0]);
    expect((await requestSignInLink(linkRequest("nobody@example.com"), h.setup, store.limiter())).status).toBe(204);
    expect([store.calls.length, h.paths(), h.gotrue.lastLink("nobody@example.com")]).toEqual([1, [START], null]);
  });
});

describe("after the link", () => {
  it("opens the page asked for and makes nothing, so a mail scanner's visit makes no workspace", async () => {
    const { h, jar, opened, before, user } = await confirmed();
    expect([opened.status, opened.headers.get("location"), before, user.appMetadata]).toEqual([303, "/customers", [START], {}]);
    const asked = await session(h, jar);
    expect([await body(asked), jar.apply(asked).values.size > 0, h.paths()]).toEqual([[403, { error: "no_workspace", userId: user.id }], true, []]);
    // Next.js answers HEAD with GET unless the route has its own, and the token works once.
    const direct = vi.spyOn(globalThis, "fetch"), route = await import("../src/app/auth/confirm/route");
    expect([route.HEAD().status, direct.mock.calls.length]).toEqual([204, 0]);
  });

  it("makes the workspace when the page asks, takes the claim into the session and opens setup", async () => {
    const { h, jar, user } = await confirmed();
    const done = await finish(h, jar);
    expect([await body(done), h.paths(), h.store.sessions.size]).toEqual([[200, { setUp: true }], [COMPLETE], 1]);
    expect([forwardedClaims(h.apiCalls[0]!).sub, h.apiCalls[0]!.init.method, h.apiCalls[0]!.init.body ?? null]).toEqual([user.id, "POST", null]);
    expect(await body(await session(h, jar.apply(done)))).toMatchObject([200, { tenantId: user.appMetadata.tenant_id, userId: user.id, role: "owner" }]);
  });

  it("goes to setup only while no template is applied, also when an earlier answer was lost", async () => {
    for (const [applied, answer, setUp] of [[false, {}, true], [true, {}, false], [true, { setup: status(503) }, true]] as const) {
      const { h, jar } = await confirmed();
      Object.assign(h, { outcome: "exists", applied, answer });
      expect([await body(await finish(h, jar)), h.paths()]).toEqual([[200, { setUp }], [COMPLETE, "/v1/setup"]]);
    }
  });

  it("changes nothing for a person who has a workspace, or while sign-up is off", async () => {
    const h = createSignUpHarness();
    await ask(h, h.owner.email, "/customers");
    const opened = await open(h, h.owner.email);
    expect([opened.headers.get("location"), (await session(h, new Jar().apply(opened))).status]).toEqual(["/customers", 200]);
    const off = await confirmed();
    expect(await body(await session(off.h, off.jar, null))).toEqual([401, { error: "expired" }]);
  });
});

describe("finishing later", () => {
  it.each(["created", "email_in_use"] as const)("rejects a stale retry before %s can affect another user", async (outcome) => {
    const { h, jar } = await confirmed();
    h.answer = { complete: status(503) };
    expect((await finish(h, jar)).status).toBe(502);
    h.answer = {}; h.outcome = outcome;
    const email = "other@example.com";
    await ask(h, email);
    const other = new Jar().apply(await open(h, email)), sessions = h.store.sessions.size;
    h.apiCalls.length = 0;
    const refused = await finish(h, other);
    expect([refused.status, refused.headers.has("set-cookie"), h.paths(), h.store.sessions.size]).toEqual([412, false, [], sessions]);
    expect(h.users.find((u) => u.email === email)!.appMetadata).toEqual({});
  });

  it("only signs out the original user when choosing a different email", async () => {
    const { h, jar, user } = await confirmed();
    const change = (cookies: Jar) => signOut(new Request(`${ORIGIN}/api/sign-out`, {
      method: "POST", headers: { Cookie: cookies.header(), ...sameOrigin({ "X-ZS-Opened-For": `/${user.id}` }) },
    }), h.setup);
    const other = await signInThroughLink(h);
    const refused = await change(other);
    expect([refused.status, refused.headers.has("set-cookie"), h.store.sessions.size]).toEqual([401, false, 2]);
    expect([(await change(jar)).status, h.store.sessions.size, (await session(h, other)).status]).toEqual([204, 1, 200]);
  });

  it("requires the original user even when the cookie already has a workspace", async () => {
    const { h, jar } = await confirmed();
    const unbound = new Request(`${ORIGIN}/api/sign-up/finish`, { method: "POST", headers: { Cookie: jar.header(), ...sameOrigin() } });
    expect((await finishSignUp(unbound, h.setup, SIGN_UP)).status).toBe(412);
    expect((await finish(h, await signInThroughLink(h))).status).toBe(412);
    expect(h.paths()).toEqual([]);
  });

  it("only counts a valid tenant id as a workspace", () => {
    const check = (tenant_id: unknown) => hasWorkspace(`x.${Buffer.from(JSON.stringify({ app_metadata: { tenant_id } })).toString("base64url")}.x`);
    expect([randomUUID(), "bad", " ", "", null, 42].map(check)).toEqual([true, false, false, false, false, false]);
  });

  it("keeps the session when the workspace could not be made, and finishes on the next try", async () => {
    const { h, jar, user } = await confirmed();
    for (const complete of [status(503), status(429), () => Response.json({ outcome: "?" }), unreachable]) {
      h.answer = { complete };
      expect([429, 502]).toContain((await finish(h, jar)).status);
      expect(await body(await session(h, jar))).toEqual([403, { error: "no_workspace", userId: user.id }]);
    }
    h.answer = {};
    const done = await finish(h, jar);
    expect([await body(done), (await session(h, jar.apply(done))).status]).toEqual([[200, { setUp: true }], 200]);
  });

  it("asks for no second workspace when another device finished first", async () => {
    const { h, jar } = await confirmed();
    h.users.find((u) => u.email === NEW)!.appMetadata.tenant_id = randomUUID();
    Object.assign(h, { outcome: "exists", applied: true });
    const done = await finish(h, jar);
    expect(await body(done)).toEqual([200, { setUp: false }]);
    h.apiCalls.length = 0;
    expect([await body(await finish(h, jar.apply(done))), h.paths()]).toEqual([[200, { setUp: false }], ["/v1/setup"]]);
  });

  it("names a limit, an outage, a taken address and an ended session", async () => {
    const { h, jar } = await confirmed();
    for (const [complete, code, error, retry] of [[status(429, { "Retry-After": "7200" }), 429, "rate_limited", "7200"],
      [status(503), 502, "unavailable", null]] as const) {
      h.answer = { complete };
      const res = await finish(h, jar);
      expect([...(await body(res)), res.headers.get("retry-after"), jar.apply(res).values.size > 0]).toEqual([code, { error }, retry, true]);
    }
    h.answer = {}; h.outcome = "email_in_use";
    // Only this device is signed out: the address may be in use on another one.
    await signInThroughLink(h, NEW);
    const taken = await finish(h, jar), left = new Jar();
    jar.values.forEach((value, name) => left.values.set(name, value));
    expect([await body(taken), h.store.sessions.size, left.apply(taken).values.size]).toEqual([[409, { error: "email_in_use" }], 1, 0]);
    const ended = await finish(h, jar);
    expect([ended.status, new Jar().apply(ended).values.size, jar.apply(ended).values.size]).toEqual([401, 0, 0]);
    expect((await finish(h, new Jar())).status).toBe(401);
  });

  it("stays unfinished while the session cannot take the claim", async () => {
    const { h, jar } = await confirmed();
    const restore = replaceAuth(h, "/auth/v1/token", authError(429, "over_request_rate_limit"));
    const first = await finish(h, jar);
    expect(await body(first)).toEqual([502, { error: "unavailable" }]);
    restore(); h.outcome = "exists";
    expect(await body(await finish(h, jar.apply(first)))).toEqual([200, { setUp: true }]);
  });

  it("does not call it done when the new token still names no workspace", async () => {
    const { h, jar } = await confirmed();
    h.answer = { complete: () => Response.json({ outcome: "created" }) };
    expect(await body(await finish(h, jar))).toEqual([502, { error: "unavailable" }]);
  });

  it("gives up on an API that does not answer", async () => {
    const { h, jar } = await confirmed();
    h.config.timeoutMs = 20;
    h.api = (call) => new Promise((_, reject) => { call.init.signal!.addEventListener("abort", () => reject(new Error("gave up"))); });
    expect([(await finish(h, jar)).status, (await ask(h)).status]).toEqual([502, 502]);
  });

  it("refuses another site and another method, and answers 404 while sign-up is off", async () => {
    const { h, jar } = await confirmed();
    expect((await finish(h, jar, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await finish(h, jar, {}, null)).status).toBe(404);
    const get = new Request(`${ORIGIN}/api/sign-up/finish`, { headers: { Cookie: jar.header(), ...sameOrigin() } });
    expect([(await finishSignUp(get, h.setup, SIGN_UP)).status, h.paths()]).toEqual([405, []]);
  });
});

describe("the switch", () => {
  it("is off when unset, on any other value and in production, and closed without a safe API and secret", () => {
    const on = { DASHBOARD_SIGN_UP: "on", DASHBOARD_SIGN_IN_LIMITER_SECRET: LIMITER_SECRET, ZS_API_URL: "https://api.example.com" };
    const report = vi.fn(), read = (vars: Record<string, string | undefined>) => signUpFromEnv({ ...on, ...vars }, report);
    expect([read({}), read({ DASHBOARD_SIGN_UP: " on " }), read({ VERCEL_ENV: "preview" })]).toEqual([SIGN_UP, SIGN_UP, SIGN_UP]);
    for (const off of [{ DASHBOARD_SIGN_UP: undefined }, { DASHBOARD_SIGN_UP: "" }, { DASHBOARD_SIGN_UP: "true" }, { DASHBOARD_SIGN_UP: "ON" },
      { VERCEL_ENV: "production" }, { VERCEL_ENV: " production " }, { ZS_API_URL: "" }]) expect(read(off), JSON.stringify(off)).toBeNull();
    expect(report).not.toHaveBeenCalled();
    for (const bad of [{ DASHBOARD_SIGN_IN_LIMITER_SECRET: "short" }, { DASHBOARD_SIGN_IN_LIMITER_SECRET: undefined },
      { ZS_API_URL: "http://api.example.com" }]) expect(read(bad), JSON.stringify(bad)).toEqual({ secret: null });
    expect(report.mock.calls.length).toBe(3);
  });
});

it("the routes obey the switch", async () => {
  const { jar, user } = await confirmed(), calls: string[] = [];
  const [start, end, who] = await Promise.all([import("../src/app/api/sign-up/route"), import("../src/app/api/sign-up/finish/route"),
    import("../src/app/api/session/route")]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    calls.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
    return new Response(null, { status: 503 });
  });
  const live = { NEXT_PUBLIC_API_MODE: "live", ZS_API_URL: "https://api.example.com", SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: ANON_KEY,
    DASHBOARD_SIGN_IN_LIMITER_SECRET: LIMITER_SECRET, DASHBOARD_SIGN_UP: "on", VERCEL_ENV: "preview" };
  for (const [vars, codes, paths] of [[{ DASHBOARD_SIGN_UP: "" }, [404, 404, 502], ["/v1/me"]],
    [{ VERCEL_ENV: "production" }, [404, 404, 502], ["/v1/me"]], [{}, [502, 502, 403], [START, COMPLETE]]] as const) {
    for (const [name, value] of Object.entries({ ...live, ...vars })) vi.stubEnv(name, value);
    calls.length = 0;
    const cookie = { headers: { Cookie: jar.header(), ...sameOrigin() } };
    const postFinish = (id: string) => end.POST(new Request(`${ORIGIN}/api/sign-up/finish`, {
      method: "POST", headers: { ...cookie.headers, "X-ZS-Sign-Up-User": id },
    }));
    if (codes[2] === 403) {
      expect([(await postFinish(randomUUID())).status, calls]).toEqual([412, []]);
    }
    const answers = [await start.POST(linkRequest(NEW, undefined, {}, `${ORIGIN}/api/sign-up`)),
      await postFinish(user.id), await who.GET(new Request(`${ORIGIN}/api/session`, cookie))];
    expect([answers.map((a) => a.status), calls], JSON.stringify(vars)).toEqual([codes, paths]);
  }
});

it("never puts a token, the secret or the address in a log", async () => {
  const lines: unknown[][] = [];
  for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...a) => { lines.push(a); });
  const { h, jar } = await confirmed();
  h.outcome = "email_in_use";
  await finish(h, jar);
  const text = JSON.stringify(lines);
  for (const secret of [LIMITER_SECRET, ANON_KEY, NEW, "eyJ", AUTH_COOKIE]) expect(text).not.toContain(secret);
});
