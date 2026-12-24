import { describe, expect, it, vi } from "vitest";
import { sessionForRequest } from "../src/lib/server/session";
import { assertSameCompany, isOtherCompany, sessionReader, type Session } from "../src/lib/session";
import { PILOT_COOKIE } from "../src/lib/server/supabase";
import { createLiveHarness, forwardedClaims, LIVE_BUSINESS, ORIGIN, setCookies, signInThroughLink } from "./helpers/live";

const req = (cookie?: string) => new Request(`${ORIGIN}/api/session`, { headers: cookie ? { Cookie: cookie } : {} });
const signedIn = async () => { const h = createLiveHarness(); return { h, jar: await signInThroughLink(h) }; };
const getJson = async (res: Response) => [res.status, await res.json()] as const;

describe("the company of a tab", () => {
  it("stops a write unless the same company is still signed in", async () => {
    const check = (now: Session) => assertSameCompany("a", async () => now)
      .then(() => "ok", (e: { kind: string; status: number | null }) => [e.kind, e.status, isOtherCompany(e)]);
    const member = { status: "signed_in", userId: "u", role: "owner" } as const;
    expect(await check({ ...member, tenantId: "a" })).toBe("ok");
    expect(await check({ ...member, tenantId: "b" })).toEqual(["forbidden", 403, true]);
    expect(await check({ status: "signed_out", reason: "expired" })).toEqual(["unauthorized", 401, false]);
    expect(await check({ status: "signed_out", reason: "no_access" })).toEqual(["forbidden", 403, false]);
    // Only a phone without a signal is told that it looks offline.
    expect(await check({ status: "unavailable" })).toEqual(["server", null, false]);
    expect(await check({ status: "unavailable", offline: true })).toEqual(["network", null, false]);
  });

  it("asks the server who is signed in, outside the demo", async () => {
    const answers = [Response.json({ tenantId: "b", userId: "u", role: "owner" }), Response.json({ error: "unavailable" }, { status: 502 }),
      new Response("<html>gateway</html>")];
    const asked = vi.fn(async () => { const next = answers.shift(); if (!next) throw new TypeError("Failed to fetch"); return next; });
    vi.stubGlobal("fetch", asked);
    try {
      const read = sessionReader({ mode: "live", demo: null });
      expect([await read(), await read(), await read(), await read()]).toEqual([{ status: "signed_in", tenantId: "b", userId: "u", role: "owner" },
        { status: "unavailable" }, { status: "unavailable" }, { status: "unavailable", offline: true }]);
      expect(asked).toHaveBeenCalledWith("/api/session", { cache: "no-store", credentials: "same-origin" });
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("GET /api/session", () => { it("forwards /v1/me?include=profile and handles older/newer API shapes", async () => {
    const { h, jar } = await signedIn(); const live = h.api;
    const base = { tenantId: h.tenantId, userId: h.owner.id, role: "owner" };
    const full = { ...base, businessName: LIVE_BUSINESS, email: h.owner.email };
    const res = await sessionForRequest(req(jar.header()), h.setup);
    expect([res.status, res.headers.get("cache-control"), await res.json()]).toEqual([200, "no-store", full]);
    expect([h.apiCalls.map((c) => c.url), forwardedClaims(h.apiCalls[0]!).sub])
      .toEqual([["http://api.internal:8787/v1/me?include=profile"], h.owner.id]);
    h.api = async (call) => {
      const ans = await live(call); const { businessName: _n, email: _e, ...older } = await ans.json();
      return Response.json(older, { status: ans.status });
    };
    expect(await getJson(await sessionForRequest(req(jar.header()), h.setup))).toEqual([200, base]);
    h.api = async (call) => Response.json({ ...(await (await live(call)).json()), timeZone: "UTC" });
    expect(await getJson(await sessionForRequest(req(jar.header()), h.setup))).toEqual([200, full]);
  });

  it("rejects missing, pilot, ended-session, non-member, unavailable, and unconfigured requests", async () => {
    const h = createLiveHarness();
    expect(await getJson(await sessionForRequest(req(), h.setup))).toEqual([401, { error: "signed_out" }]);
    const pilot = await sessionForRequest(req(`${PILOT_COOKIE}=v1.9999999999.abc.def`), h.setup);
    expect([await getJson(pilot), setCookies(pilot).get(PILOT_COOKIE)?.value, h.apiCalls.length])
      .toEqual([[401, { error: "expired" }], null, 0]);
    const ended = await signedIn();
    await ended.h.store.endSession([...ended.h.store.sessions.keys()][0]!);
    const exp = await sessionForRequest(req(ended.jar.header()), ended.h.setup);
    expect([await getJson(exp), [...setCookies(exp).values()].every((c) => c.value === null)])
      .toEqual([[401, { error: "expired" }], true]);
    const active = await signedIn();
    active.h.api = async () => Response.json({ error: { code: "Forbidden", message: "Forbidden", details: {} } }, { status: 403 });
    expect(await getJson(await sessionForRequest(req(active.jar.header()), active.h.setup))).toEqual([403, { error: "no_access" }]);
    active.h.api = async () => { throw new TypeError("fetch failed"); };
    expect((await sessionForRequest(req(active.jar.header()), active.h.setup)).status).toBe(502);
    active.h.api = async () => Response.json({ tenantId: "x" });
    expect((await sessionForRequest(req(active.jar.header()), active.h.setup)).status).toBe(502);
    expect([ await getJson(await sessionForRequest(req(), null)),
      await getJson(await sessionForRequest(req(), { ok: false, problem: "no Supabase URL" })),
    ]).toEqual([[503, { error: "unconfigured" }], [503, { error: "misconfigured" }]]);
  });
});
