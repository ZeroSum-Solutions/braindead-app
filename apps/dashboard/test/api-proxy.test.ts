import { describe, expect, it } from "vitest";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import { liveSetupFromEnv } from "../src/lib/server/live-config";
import { AUTH_COOKIE, PILOT_COOKIE } from "../src/lib/server/supabase";
import { errCode, sentBody, sentHeaders, signedInOwner } from "./dashboard-kit";
import { ANON_KEY, API_URL, createLiveHarness, forwardedClaims, ORIGIN, setCookies, signInThroughLink } from "./helpers/live";
import { chunkedBody, chunks, manualTimer, settle } from "./helpers/streams";

const CONTACTS = ["v1", "crm", "contacts"];
const DENY = ("healthz v1/admin/users v1/crm v1/crm/.. v2/crm/deals v1/me/x v1/approvals/.. v1/approval v1/inbox v1/home " +
  "v1/agents v1/agent/followup v1/calendar v1/business/x v1/businesses oauth/google/callback v1/enrichment v1/contacts " +
  "v1/enrichment/.. v1/contact/c-1/enrichment v1/setup/.. v2/setup v1/billing/invoices").split(" ");
const GETS = ("v1/me v1/members v1/approvals v1/approvals/a-1 v1/sources v1/inbox/threads v1/inbox/threads/c_x v1/home/results " +
  "v1/agents/followup v1/agents/followup/runs v1/agents/followup/runs/r-1 v1/sites v1/sites/s-1/releases v1/transcriptions " +
  "v1/transcriptions/j-1 v1/document-intake/jobs v1/document-intake/jobs/j-1 v1/calendar/connections v1/business " +
  "v1/contacts/c-1/enrichment v1/enrichment/proposals v1/enrichment/requests/r-1 v1/billing/plan v1/wallet v1/actions " +
  "v1/actions/x-1 v1/setup").split(" ");
const POSTS = ("v1/approvals/a-1/approve v1/billing/portal v1/billing/plan/checkout v1/approvals v1/sources " +
  "v1/enrichment/requests v1/contacts/c-1/enrichment/block v1/agents/followup/kill v1/agents/followup/runs " +
  "v1/setup/apply v1/setup/booking-pages/p-1/published").split(" ");

async function signedIn(options?: Parameters<typeof createLiveHarness>[0]) {
  const { harness, jar } = await signedInOwner(options);
  const req = (m: string, p: string, body?: unknown, h: Record<string, string> = {}) => new Request(`${ORIGIN}/api/${p}`, {
    method: m, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    headers: { Cookie: jar.header(), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...h },
  });
  const go = (m: string, p: string, body?: unknown, h: Record<string, string> = {}, setup = harness.setup) =>
    proxyApiRequest(req(m, p, body, h), p.split("/"), setup);
  return { harness, jar, req, go };
}

describe("api proxy sign-in and guards", () => {
  it("refuses anon, bearer, pilot cookie; forwards member token; refreshes and revokes sessions", async () => {
    const h = createLiveHarness();
    const anon = await proxyApiRequest(new Request(`${ORIGIN}/api/v1/crm/contacts`), CONTACTS, h.setup);
    expect([anon.status, await errCode(anon), anon.headers.get("cache-control")]).toEqual([401, "Unauthorized", "no-store"]);
    const tok = (await h.gotrue.signIn(h.owner)).accessToken;
    expect((await proxyApiRequest(new Request(`${ORIGIN}/api/v1/crm/contacts`,
      { headers: { Authorization: `Bearer ${tok}` } }), CONTACTS, h.setup)).status).toBe(401);
    const pilot = await proxyApiRequest(new Request(`${ORIGIN}/api/v1/crm/contacts`,
      { headers: { Cookie: `${PILOT_COOKIE}=v1.9999999999.abc.def` } }), CONTACTS, h.setup);
    expect([pilot.status, setCookies(pilot).get(PILOT_COOKIE)?.value]).toEqual([401, null]);
    expect(h.apiCalls).toHaveLength(0);

    const { harness, go } = await signedIn();
    const res = await go("GET", "v1/crm/contacts", undefined, { Authorization: "Bearer spoof", "Sec-Fetch-Site": "same-origin" });
    expect([res.status, res.headers.get("set-cookie")]).toEqual([200, null]);
    const c = harness.apiCalls[0]!, cl = forwardedClaims(c);
    expect([c.url, cl.sub, harness.store.sessions.get(cl.session_id), sentHeaders(c).get("cookie")])
      .toEqual([`${API_URL}/v1/crm/contacts`, harness.owner.id, harness.owner.id, null]);

    const exp = await signedIn({ ttlSeconds: 60 });
    const first = await exp.go("GET", "v1/crm/contacts"), ref = setCookies(first);
    expect(first.status).toBe(200); expect([...ref.keys()].some((n) => n.startsWith(AUTH_COOKIE))).toBe(true);
    for (const ck of ref.values()) expect(ck.header).toMatch(/HttpOnly/);
    expect(exp.harness.gotrue.calls.filter((x) => x.path === "/auth/v1/token")).toHaveLength(1);
    expect(forwardedClaims(exp.harness.apiCalls[0]!).session_id).toBe([...exp.harness.store.sessions.keys()][0]);
  });

  it.each([["revoked", undefined, 0], ["revoked before refresh", 60, 1]] as const)(
    "clears session cookies on 401 (%s)", async (_l, ttl, tokenCalls) => {
      const { harness, go } = await signedIn(ttl ? { ttlSeconds: ttl } : undefined);
      await harness.store.endSession([...harness.store.sessions.keys()][0]!);
      const res = await go("GET", "v1/crm/contacts");
      expect([res.status, harness.gotrue.calls.filter((x) => x.path === "/auth/v1/token").length]).toEqual([401, tokenCalls]);
      const cleared = setCookies(res); expect(cleared.size).toBeGreaterThan(0);
      for (const ck of cleared.values()) expect(ck.value).toBeNull();
    },
  );

  it("relays errors/keys, checks origin/Host/trustProxy, and enforces route/method/browser allowlists", async () => {
    const { harness, jar, go } = await signedIn();
    const origApi = harness.api;
    const error = { error: { code: "Conflict", message: "Request conflicts with the current state", details: { reason: "overlap" } } };
    harness.api = async () => Response.json(error, { status: 409, headers: { "Set-Cookie": "upstream=1" } });
    const res = await go("POST", "v1/booking/bookings", { resourceId: "r1" }, { "Idempotency-Key": "k-1", Origin: ORIGIN });
    const s0 = harness.apiCalls[0]!;
    expect([res.status, await res.json(), res.headers.get("set-cookie"), s0.init.method,
      sentHeaders(s0).get("idempotency-key"), sentBody(s0)])
      .toEqual([409, error, null, "POST", "k-1", { resourceId: "r1" }]);
    harness.api = origApi; harness.apiCalls.length = 0;

    for (const [m, p, h] of [["POST", "v1/crm/contacts", { Origin: "https://evil.example" }],
      ["POST", "v1/crm/contacts", { "Sec-Fetch-Site": "cross-site" }],
      ["GET", "v1/crm/deals", { "Sec-Fetch-Site": "same-site" }]] as const) {
      const r = await go(m, p, m === "GET" ? undefined : {}, h); expect([r.status, await errCode(r)]).toEqual([403, "Forbidden"]);
    }
    const form = new Request(`${ORIGIN}/api/v1/crm/contacts`, {
      method: "POST", body: "email=a", headers: { Cookie: (await signInThroughLink(harness)).header(), "Content-Type": "text/plain" },
    });
    expect((await proxyApiRequest(form, CONTACTS, harness.setup)).status).toBe(400);
    const byHost = (h: Record<string, string>) => new Request("http://localhost:3218/api/v1/crm/contacts", {
      method: "POST", body: "{}", headers: { Cookie: jar.header(), "Content-Type": "application/json", ...h },
    });
    const behind = { Host: "localhost:3000", "X-Forwarded-Host": "app.example.com", Origin: "https://app.example.com" };
    const trusted = { ok: true as const, config: { ...harness.config, trustProxy: true } };
    expect((await proxyApiRequest(byHost({ Host: "127.0.0.1:3218", Origin: "http://127.0.0.1:3218",
      "Sec-Fetch-Site": "same-origin" }), CONTACTS, harness.setup)).status).toBe(200);
    expect((await proxyApiRequest(byHost({ Host: "127.0.0.1:3218", Origin: "http://localhost:3218" }), CONTACTS, harness.setup))
      .status).toBe(403);
    expect((await proxyApiRequest(byHost(behind), CONTACTS, harness.setup)).status).toBe(403);
    expect((await proxyApiRequest(byHost(behind), CONTACTS, trusted)).status).toBe(200);

    harness.apiCalls.length = 0;
    for (const p of DENY) expect((await go("GET", p)).status, p).toBe(404);
    for (const m of ["PATCH", "HEAD", "OPTIONS"]) expect((await go(m, "v1/crm/deals")).status, m).toBe(404);
    for (const [m, p] of [["POST", "v1/actions"], ["POST", "v1/actions/x-1"], ["GET", "v1/actions/x-1/result"],
      ["GET", "v1/wallet/top-ups"], ["POST", "v1/wallet/top-ups"], ["POST", "v1/wallet"]] as const) {
      expect((await go(m, p, m === "GET" ? undefined : {}, { "Idempotency-Key": "k-d", Origin: ORIGIN })).status, `${m} ${p}`).toBe(404);
    }
    for (const p of ("v1/browser-runner/claim v1/browser-runner/runs/r-1/finish browser-runner/v1/claim " +
      "v1/browsers v1/browser/.. v1/browser/runs/r-1/..").split(" ")) {
      expect((await go("POST", p, {}, { Origin: ORIGIN })).status, p).toBe(404);
    }
    expect(harness.apiCalls).toHaveLength(0);

    for (const p of [...GETS, "v1/browser", "v1/browser/runs", "v1/browser/runs/r-1"]) {
      expect((await go("GET", p)).status, p).toBe(200);
      expect([harness.apiCalls.at(-1)!.url, harness.apiCalls.at(-1)!.init.method]).toEqual([`${API_URL}/${p}`, "GET"]);
    }
    for (const p of [...POSTS, "v1/browser/kill", "v1/browser/resume", "v1/browser/targets", "v1/browser/runs"]) {
      const k = `k-${p.split("/").at(-1)}`;
      expect((await go("POST", p, { x: 1 }, { "Idempotency-Key": k, Origin: ORIGIN })).status, p).toBe(200);
      const s = harness.apiCalls.at(-1)!;
      expect([s.init.method, s.url, sentHeaders(s).get("idempotency-key")]).toEqual(["POST", `${API_URL}/${p}`, k]);
    }
    const hdr = { Origin: ORIGIN, "Idempotency-Key": "k-put" }, settings = { enabled: true, expectedRevision: 2 };
    for (const [p, b] of [["v1/business", { expectedRevision: 1, changes: { currency: "EUR" } }],
      ["v1/agents/followup/settings", settings], ["v1/browser/settings", { enabled: true }]] as const) {
      expect((await go("PUT", p, b, hdr)).status, p).toBe(200);
      const s = harness.apiCalls.at(-1)!;
      expect([s.url, s.init.method, sentHeaders(s).get("idempotency-key"), sentBody(s)]).toEqual([`${API_URL}/${p}`, "PUT", "k-put", b]);
    }
    expect((await go("PUT", "v1/agents/followup/settings", "enabled=true", { "Content-Type": "text/plain" })).status).toBe(400);
    expect((await go("PUT", "v1/agents/followup/settings", {}, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await go("DELETE", "v1/members/m-1", undefined, { "Idempotency-Key": "k" })).status).toBe(200);
    expect(harness.apiCalls.at(-1)!.init.method).toBe("DELETE");

    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x80, 0x0a]);
    harness.api = async (call) => {
      const r = await origApi(call);
      return r.status === 401 ? r : new Response(new Blob([pdf], { type: "application/pdf" }), { headers: {
        "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="2026-09-001.pdf"',
        "X-Content-Type-Options": "nosniff",
      } });
    };
    const dl = await go("GET", "v1/browser/runs/r-1/artifacts/a-1");
    expect([dl.status, new Uint8Array(await dl.arrayBuffer()), dl.headers.get("content-type"), dl.headers.get("content-disposition"),
      dl.headers.get("x-content-type-options"), dl.headers.get("cache-control")])
      .toEqual([200, pdf, "application/pdf", 'attachment; filename="2026-09-001.pdf"', "nosniff", "no-store"]);
    const anon = new Request(`${ORIGIN}/api/v1/crm/deals`);
    expect((await proxyApiRequest(anon, ["v1", "crm", "deals"], null)).status).toBe(503);
    expect((await proxyApiRequest(anon, ["v1", "crm", "deals"], { ok: false, problem: "unset" })).status).toBe(503);
    harness.api = async () => { throw new TypeError("fetch failed"); };
    expect((await go("GET", "v1/crm/deals")).status).toBe(502);
  });
});

describe("body limits, live settings, and media routes", () => {
  const streamed = (cookie: string, body: ReadableStream<Uint8Array>, h: Record<string, string> = {}) =>
    new Request(`${ORIGIN}/api/v1/crm/contacts`, {
      method: "POST", body, duplex: "half", headers: { Cookie: cookie, "Content-Type": "application/json", ...h },
    } as RequestInit);

  it("enforces 64 KiB / 256 KiB intake apply limits, refresh on 413, 408 stall, and 400 broken", async () => {
    const { harness, jar } = await signedIn();
    const over = chunkedBody(chunks(64, 4096)), r413 = await proxyApiRequest(streamed(jar.header(), over.stream), CONTACTS, harness.setup);
    expect([r413.status, await errCode(r413), r413.headers.get("cache-control"), over.state.cancelled, over.state.served])
      .toEqual([413, "ValidationFailed", "no-store", true, 17]);
    const big = chunkedBody(chunks(64, 4096));
    expect((await proxyApiRequest(streamed(jar.header(), big.stream, { "Content-Length": String(64 * 1024 + 1) }),
      CONTACTS, harness.setup)).status).toBe(413);
    expect([big.state.pulls, harness.apiCalls.length]).toEqual([0, 0]);
    expect((await proxyApiRequest(streamed(jar.header(), chunkedBody(chunks(16, 4096)).stream), CONTACTS, harness.setup)).status).toBe(200);
    expect((harness.apiCalls[0]!.init.body as Uint8Array).byteLength).toBe(64 * 1024);

    const sReq = (p: string, total: number) => new Request(`${ORIGIN}/api/${p}`, {
      method: "POST", body: chunkedBody(chunks(total / 4096, 4096)).stream, duplex: "half",
      headers: { Cookie: jar.header(), "Content-Type": "application/json", "Idempotency-Key": "k-apply", Origin: ORIGIN },
    } as RequestInit);
    const apply = "v1/document-intake/jobs/j-1/apply", discard = "v1/document-intake/jobs/j-1/discard";
    expect([
      (await proxyApiRequest(sReq(apply, 128 * 1024), apply.split("/"), harness.setup)).status,
      (await proxyApiRequest(sReq(apply, 320 * 1024), apply.split("/"), harness.setup)).status,
      (await proxyApiRequest(sReq(discard, 128 * 1024), discard.split("/"), harness.setup)).status,
    ]).toEqual([200, 413, 413]);
    const exp = await signedIn({ ttlSeconds: 60 });
    const ref = await proxyApiRequest(streamed(exp.jar.header(), chunkedBody(chunks(64, 4096)).stream), CONTACTS, exp.harness.setup);
    expect([ref.status, [...setCookies(ref).keys()].some((n) => n.startsWith(AUTH_COOKIE))]).toEqual([413, true]);

    const slow = chunkedBody(chunks(1, 10), "stall"), { timer, start } = manualTimer();
    const pending = proxyApiRequest(streamed(jar.header(), slow.stream), CONTACTS, harness.setup, { timer: start });
    while (slow.state.pulls === 0) await settle();
    timer.fire(); const late = await pending;
    expect([late.status, await errCode(late), timer.started, slow.state.cancelled]).toEqual([408, "ValidationFailed", [15_000], true]);
    expect((await proxyApiRequest(streamed(jar.header(), chunkedBody(chunks(1, 10), "fail").stream), CONTACTS, harness.setup))
      .status).toBe(400);
  });

  it("validates live env names and handles media routes and raw uploads (IM-22)", async () => {
    const live = { ZS_API_URL: "http://localhost:8787/", SUPABASE_URL: "https://abcd.supabase.co/", SUPABASE_ANON_KEY: ANON_KEY };
    expect(liveSetupFromEnv(live)).toEqual({ ok: true, config: {
      apiUrl: "http://localhost:8787", supabaseUrl: "https://abcd.supabase.co", supabaseAnonKey: ANON_KEY, trustProxy: false,
    } });
    expect(liveSetupFromEnv({ ...live, DASHBOARD_TRUST_PROXY: "1" })).toMatchObject({ ok: true, config: { trustProxy: true } });
    expect([liveSetupFromEnv({}), liveSetupFromEnv({ NEXT_PUBLIC_API_URL: "http://localhost:8787",
      NEXT_PUBLIC_SUPABASE_URL: "https://abcd.supabase.co" })]).toEqual([null, null]);
    for (const env of [{ ZS_API_URL: live.ZS_API_URL }, { ...live, SUPABASE_URL: "" },
      { ...live, SUPABASE_URL: "ftp://abcd.supabase.co" }, { ...live, SUPABASE_ANON_KEY: "short" }]) {
      expect(liveSetupFromEnv(env), JSON.stringify(env)).toMatchObject({ ok: false });
    }
    const { harness, jar, go } = await signedIn();
    for (const p of ["v1/media/assets", "v1/media/assets/a-1/content", "v1/media/variants", "v1/media/variants/v-1/content"]) {
      expect((await go("GET", p)).status, p).toBe(200);
    }
    expect((await go("GET", "v1/media")).status).toBe(404);
    const rej = await go("POST", "v1/media/variants/v-1/reject", { sha256: "a".repeat(64) }, { "Idempotency-Key": "k-r", Origin: ORIGIN });
    expect([rej.status, harness.apiCalls.at(-1)!.url, rej.headers.get("x-content-type-options")])
      .toEqual([200, `${API_URL}/v1/media/variants/v-1/reject`, "nosniff"]);
    const up = (body: BodyInit, type: string, extra: Record<string, string> = {}) => new Request(`${ORIGIN}/api/v1/media/assets`, {
      method: "POST", body, headers: { Cookie: jar.header(), "Content-Type": type, "Idempotency-Key": "k-up", Origin: ORIGIN, ...extra },
    });
    const bytes = new Uint8Array(200 * 1024).fill(7);
    expect((await proxyApiRequest(up(bytes, "image/png"), ["v1", "media", "assets"], harness.setup)).status).toBe(200);
    const sent = harness.apiCalls.at(-1)!;
    expect([sent.url, sentHeaders(sent).get("content-type"), sentHeaders(sent).get("idempotency-key"),
      new Uint8Array(sent.init.body as ArrayBuffer)]).toEqual([`${API_URL}/v1/media/assets`, "image/png", "k-up", bytes]);
    const before = harness.apiCalls.length;
    for (const t of ["text/plain", "image/svg+xml", "multipart/form-data; boundary=x", "application/json", "image/png; charset=x"]) {
      expect((await proxyApiRequest(up("x", t), ["v1", "media", "assets"], harness.setup)).status, t).toBe(400);
    }
    const wrong = new Request(`${ORIGIN}/api/v1/media/variants`, {
      method: "POST", body: "x", headers: { Cookie: jar.header(), "Content-Type": "image/png", Origin: ORIGIN },
    });
    expect((await proxyApiRequest(wrong, ["v1", "media", "variants"], harness.setup)).status).toBe(400);
    expect((await proxyApiRequest(up("x", "image/png", { "Content-Length": String(10 * 1024 * 1024 + 1) }),
      ["v1", "media", "assets"], harness.setup)).status).toBe(413);
    expect((await proxyApiRequest(up("x", "image/png", { Origin: "https://evil.example" }),
      ["v1", "media", "assets"], harness.setup)).status).toBe(403);
    expect(harness.apiCalls).toHaveLength(before);
  });
});
