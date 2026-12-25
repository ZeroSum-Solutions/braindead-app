import { describe, expect, it } from "vitest";
import {
  AuthUnavailable, createSupabaseSessionCheck, mapError, parseSessionCheckEnv, readLiveUser, type SessionCheckInput,
} from "../src/index.js";

const URL = "https://abcdefghijklmnopqrst.supabase.co", ACTOR = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const T0 = Date.parse("2026-10-19T08:00:00.000Z");
const usr = (f: Record<string, unknown> = {}) => Response.json({ id: ACTOR, email: "owner@example.com", ...f });
const ref = (st: number, code: string) => Response.json({ code: st, error_code: code, msg: code }, { status: st });
const inp = (token = "h.p.s", expiresAt = T0 / 1000 + 3600): SessionCheckInput =>
  ({ token, tenantId: "t", actorId: ACTOR, sessionId: "s", expiresAt });

function mk(answers: (Response | Error)[], cacheSeconds = 5) {
  let now = T0;
  const calls: { url: string; headers: Headers }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  };
  return { calls, adv: (ms: number) => { now += ms; },
    check: createSupabaseSessionCheck({ supabaseUrl: URL, anonKey: "anon", clock: { now: () => new Date(now) }, fetch, cacheSeconds }) };
}

describe("Supabase session check & config", () => {
  it("queries /auth/v1/user, maps responses, fails closed 503, caches properly, validates env", async () => {
    const q = mk([usr()]);
    expect([await q.check.isLive(inp()), q.calls.length, q.calls[0]!.url, q.calls[0]!.headers.get("authorization"),
      q.calls[0]!.headers.get("apikey")]).toEqual([true, 1, `${URL}/auth/v1/user`, "Bearer h.p.s", "anon"]);
    for (const [resp, exp] of [[ref(403, "session_not_found"), false], [ref(401, "bad_jwt"), false], [ref(403, "user_banned"), false],
      [ref(404, "user_not_found"), false], [usr({ id: "x" }), false], [usr({ banned_until: "2026-10-20T00:00:00Z" }), false],
      [usr({ banned_until: "2026-10-18T00:00:00Z" }), true], [usr({ deleted_at: "2026-10-18T00:00:00Z" }), false]] as const)
      expect(await mk([resp]).check.isLive(inp())).toBe(exp);
    for (const ans of [new TypeError("net"), new Response("502", { status: 502 }), new Response("429", { status: 429 }),
      new Response("bad", { status: 200 }), Response.json({ unexpected: true })]) {
      const e = await mk([ans]).check.isLive(inp()).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(AuthUnavailable);
      expect(mapError(e)).toMatchObject({ status: 503, body: { error: { code: "Unavailable" } } });
    }
    const live = mk([usr()]);
    expect(await live.check.isLive(inp())).toBe(true);
    live.adv(4_999);
    expect([await live.check.isLive(inp()), live.calls.length]).toEqual([true, 1]);
    live.adv(1);
    await live.check.isLive(inp());
    await live.check.isLive(inp("d.e.f"));
    expect(live.calls).toHaveLength(3);
    const ended = mk([ref(403, "session_not_found"), usr()]);
    expect([await ended.check.isLive(inp()), await ended.check.isLive(inp()), ended.calls.length]).toEqual([false, true, 2]);
    const out = mk([usr(), ref(403, "session_not_found")]);
    expect(await out.check.isLive(inp())).toBe(true);
    out.adv(5_000);
    expect(await out.check.isLive(inp())).toBe(false);
    const exp = mk([usr()]);
    await exp.check.isLive(inp("a.b.c", T0 / 1000 + 2));
    exp.adv(2_000);
    await exp.check.isLive(inp("a.b.c", T0 / 1000 + 2));
    expect(exp.calls).toHaveLength(2);
    const zero = mk([usr()], 0);
    await zero.check.isLive(inp());
    await zero.check.isLive(inp());
    expect(zero.calls).toHaveLength(2);
    expect(() => createSupabaseSessionCheck({ supabaseUrl: URL, anonKey: "k", clock: { now: () => new Date(T0) }, cacheSeconds: 31 }))
      .toThrow(/0 to 30/);
    expect(() => parseSessionCheckEnv({})).toThrow(/SESSION_CHECK must be supabase or local-stub/);
    expect(() => parseSessionCheckEnv({ SESSION_CHECK: "database" })).toThrow(/SESSION_CHECK/);
    expect(parseSessionCheckEnv({ SESSION_CHECK: "local-stub" })).toEqual({ method: "local-stub" });
    expect(() => parseSessionCheckEnv({ SESSION_CHECK: "supabase" })).toThrow(/SUPABASE_URL is required.*SUPABASE_ANON_KEY is required/);
    for (const u of ["http://abcd.supabase.co", "ftp://abcd.supabase.co", "https://user:pw@abcd.supabase.co", "not a url"])
      expect(() => parseSessionCheckEnv({ SESSION_CHECK: "supabase", SUPABASE_URL: u, SUPABASE_ANON_KEY: "k" })).toThrow(/SUPABASE_URL/);
    expect(parseSessionCheckEnv({ SESSION_CHECK: "supabase", SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_ANON_KEY: "k", SESSION_CACHE_SECONDS: "0" }))
      .toEqual({ method: "supabase", supabaseUrl: "http://127.0.0.1:54321", anonKey: "k", cacheSeconds: 0 });
    expect(() => createSupabaseSessionCheck({ supabaseUrl: "nope", anonKey: "k", clock: { now: () => new Date(T0) } })).toThrow(/Invalid URL/);
  });

  it("reads the live user, and takes an answer with an odd value as none, which closes no other route", async () => {
    const read = (answer: Response) => readLiveUser({ supabaseUrl: URL, anonKey: "anon", clock: { now: () => new Date(T0) },
      fetch: async () => answer }, "h.p.s");
    const whole = { email: "owner@example.com", email_confirmed_at: "2026-10-19T07:00:00Z", is_anonymous: false, app_metadata: { tenant_id: "t" } };
    expect(await read(usr(whole))).toEqual({ id: ACTOR, ...whole });
    const none = { email: null, email_confirmed_at: null, is_anonymous: null, app_metadata: null };
    expect(await read(usr(none))).toEqual({ id: ACTOR, ...none });
    for (const odd of [{ email: 5 }, { email_confirmed_at: 1 }, { email_confirmed_at: "soon" }, { is_anonymous: "false" }, { app_metadata: ["t"] }]) {
      await expect(read(usr(odd)), JSON.stringify(odd)).rejects.toBeInstanceOf(AuthUnavailable);
      expect(await mk([usr(odd)]).check.isLive(inp()), JSON.stringify(odd)).toBe(true);
    }
    await expect(read(usr({ banned_until: "soon" }))).rejects.toBeInstanceOf(AuthUnavailable);
    expect(await read(ref(403, "session_not_found"))).toBeNull();
  });

  it("sends the token nowhere else, and ends with its caller or after its own time limit", async () => {
    const seen: RequestInit[] = [];
    const hang = ((_url: string, init: RequestInit) => { seen.push(init); return new Promise((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason)); }); }) as never;
    const read = (timeoutMs: number, signal?: AbortSignal) =>
      readLiveUser({ supabaseUrl: URL, anonKey: "anon", clock: { now: () => new Date(T0) }, fetch: hang, timeoutMs }, "h.p.s", signal);
    await expect(read(20)).rejects.toBeInstanceOf(AuthUnavailable);
    await expect(read(20, new AbortController().signal)).rejects.toBeInstanceOf(AuthUnavailable);
    const caller = new AbortController(), waiting = read(60_000, caller.signal);
    caller.abort();
    await expect(waiting).rejects.toBeInstanceOf(AuthUnavailable);
    expect(seen.map((init) => init.redirect)).toEqual(["error", "error", "error"]);
  });
});
