import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import { readBoundedBody } from "../src/lib/server/body";
import { liveSetupFromEnv } from "../src/lib/server/live-config";
import { PILOT_COOKIE } from "../src/lib/server/supabase";
import {
  boomApi, ckVal, errCode, hasAuthCk, hdr, httpsSetup, proxyReq, sentBody, signedInOwner, UNSET,
} from "./dashboard-kit";
import { ANON_KEY, API_URL, createLiveHarness, forwardedClaims, ORIGIN, setCookies, signInThroughLink } from "./helpers/live";
import { chunkedBody, chunks, manualTimer, settle } from "./helpers/streams";

const CONTACTS = ["v1", "crm", "contacts"];
const DENY = ("healthz v1/admin/users v1/crm v1/crm/.. v2/crm/deals v1/me/x v1/approvals/.. v1/approval v1/inbox v1/home " +
  "v1/agents v1/agent/followup v1/calendar v1/business/x v1/businesses oauth/google/callback v1/enrichment v1/contacts " +
  "v1/enrichment/.. v1/contact/c-1/enrichment v1/setup/.. v2/setup v1/billing/invoices " +
  "v1/exports v1/exports/x-1 v1/exports/x-1/files v1/exports/x-1/files/contacts/all v1/exports/x-1/rows/contacts " +
  "v1/exports/x-1/files/contacts.csv v1/alert v1/alerts/..").split(" ");
const GETS = ("v1/me v1/members v1/approvals v1/approvals/a-1 v1/sources v1/inbox/threads v1/inbox/threads/c_x v1/home/results v1/home/briefing " +
  "v1/agents/followup v1/agents/followup/runs v1/agents/followup/runs/r-1 v1/sites v1/sites/s-1/releases v1/transcriptions " +
  "v1/transcriptions/j-1 v1/document-intake/jobs v1/document-intake/jobs/j-1 v1/calendar/connections v1/business " +
  "v1/contacts/c-1/enrichment v1/enrichment/proposals v1/enrichment/requests/r-1 v1/billing/plan v1/wallet v1/actions " +
  "v1/actions/x-1 v1/setup v1/browser v1/browser/runs v1/browser/runs/r-1 v1/exports/x-1/files/company-facts v1/alerts").split(" ");
const POSTS = ("v1/approvals/a-1/approve v1/billing/portal v1/billing/plan/checkout v1/approvals v1/sources " +
  "v1/enrichment/requests v1/contacts/c-1/enrichment/block v1/agents/followup/kill v1/agents/followup/runs " +
  "v1/setup/apply v1/setup/booking-pages/p-1/published v1/browser/kill v1/browser/resume v1/browser/targets v1/browser/runs " +
  "v1/exports v1/home/briefing/open v1/alerts/devices").split(" ");
const signedIn = async (options?: Parameters<typeof createLiveHarness>[0]) => {
  const { harness, jar } = await signedInOwner(options);
  return { harness, jar, go: (m: string, p: string, body?: unknown, h: Record<string, string> = {}, setup = harness.setup) =>
    proxyReq(harness, jar, m, p, body, h, {}, setup) };
};

describe("api proxy sign-in, guards, body reader, and media routes", () => {
  it("refuses anon/bearer/pilot, forwards member token, refreshes and revokes sessions", async () => {
    const h = createLiveHarness(), tok = (await h.gotrue.signIn(h.owner)).accessToken;
    const reqC = (headers: Record<string, string> = {}) =>
      proxyApiRequest(new Request(`${ORIGIN}/api/v1/crm/contacts`, { headers }), CONTACTS, h.setup);
    const anon = await reqC(), bearer = await reqC({ Authorization: `Bearer ${tok}` });
    const pilot = await reqC({ Cookie: `${PILOT_COOKIE}=v1.9999999999.abc.def` });
    expect([anon.status, await errCode(anon), anon.headers.get("cache-control"), bearer.status, pilot.status,
      ckVal(pilot, PILOT_COOKIE), h.apiCalls.length]).toEqual([401, "Unauthorized", "no-store", 401, 401, null, 0]);
    const { harness, go } = await signedIn();
    const res = await go("GET", "v1/crm/contacts", undefined, { Authorization: "Bearer spoof", "Sec-Fetch-Site": "same-origin" });
    const c = harness.apiCalls[0]!, cl = forwardedClaims(c);
    expect([res.status, res.headers.get("set-cookie"), c.url, cl.sub, harness.store.sessions.get(cl.session_id), hdr(c, "cookie")])
      .toEqual([200, null, `${API_URL}/v1/crm/contacts`, harness.owner.id, harness.owner.id, null]);
    const exp = await signedIn({ ttlSeconds: 60 }), first = await exp.go("GET", "v1/crm/contacts"), ref = setCookies(first);
    expect([first.status, hasAuthCk(first), exp.harness.gotrue.calls.filter((x) => x.path === "/auth/v1/token").length,
      forwardedClaims(exp.harness.apiCalls[0]!).session_id]).toEqual([200, true, 1, [...exp.harness.store.sessions.keys()][0]]);
    for (const ck of ref.values()) expect(ck.header).toMatch(/HttpOnly/);
    for (const [ttl, tokenCalls] of [[undefined, 0], [60, 1]] as const) {
      const rv = await signedIn(ttl ? { ttlSeconds: ttl } : undefined);
      await rv.harness.store.endSession([...rv.harness.store.sessions.keys()][0]!);
      const out = await rv.go("GET", "v1/crm/contacts"), cleared = setCookies(out);
      expect([out.status, rv.harness.gotrue.calls.filter((x) => x.path === "/auth/v1/token").length, cleared.size > 0])
        .toEqual([401, tokenCalls, true]);
      for (const ck of cleared.values()) expect(ck.value).toBeNull();
    }
  });

  it("refuses a tab that was opened for another company or person, before the API hears of it", async () => {
    const { harness, go } = await signedIn(), me = `${harness.tenantId}/${harness.owner.id}`;
    const call = async (m: string, p: string, openedFor: string) => {
      const r = await go(m, p, m === "GET" ? undefined : {}, { "Idempotency-Key": "k-1", Origin: ORIGIN, "X-ZS-Opened-For": openedFor });
      return [r.status, r.ok ? null : await r.json(), r.headers.get("set-cookie")];
    };
    const refused = [401, { error: { code: "Unauthorized", message: "Invalid or missing access token", details: { reason: "other_sign_in" } } }, null];
    for (const other of [`${randomUUID()}/${harness.owner.id}`, `${harness.tenantId}/${randomUUID()}`, harness.tenantId, "null", ""]) {
      expect([await call("GET", "v1/crm/contacts", other), await call("POST", "v1/exports", other)], other).toEqual([refused, refused]);
    }
    expect(harness.apiCalls).toHaveLength(0);
    // The one who is signed in stays signed in, and the API does not get the header.
    expect([await call("GET", "v1/crm/contacts", me), await call("POST", "v1/exports", me)]).toEqual([[200, null, null], [200, null, null]]);
    expect(harness.apiCalls.map((c) => hdr(c, "x-zs-opened-for"))).toEqual([null, null]);
  });

  it("leaves it to the API what the same person sees who is in no company any more", async () => {
    const harness = createLiveHarness();
    harness.owner.appMetadata = {};
    const jar = await signInThroughLink(harness);
    const ask = async (userId: string) => (await proxyReq(harness, jar, "GET", "v1/crm/contacts", undefined,
      { "X-ZS-Opened-For": `${harness.tenantId}/${userId}` })).status;
    expect([await ask(harness.owner.id), harness.apiCalls.length]).toEqual([401, 1]); // The API's own refusal.
    expect([await ask(randomUUID()), harness.apiCalls.length]).toEqual([401, 1]);
  });

  it("relays errors/keys, checks origin/Host/trustProxy, and enforces route/method/browser allowlists", async () => {
    const { harness, jar, go } = await signedIn(), origApi = harness.api;
    const error = { error: { code: "Conflict", message: "Request conflicts with the current state", details: { reason: "overlap" } } };
    harness.api = async () => Response.json(error, { status: 409, headers: { "Set-Cookie": "upstream=1" } });
    const res = await go("POST", "v1/booking/bookings", { resourceId: "r1" }, { "Idempotency-Key": "k-1", Origin: ORIGIN });
    const s0 = harness.apiCalls[0]!;
    expect([res.status, await res.json(), res.headers.get("set-cookie"), s0.init.method, hdr(s0, "idempotency-key"), sentBody(s0)])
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
    const byHost = (h: Record<string, string>, setup = harness.setup) => proxyApiRequest(
      new Request("http://localhost:3218/api/v1/crm/contacts", {
        method: "POST", body: "{}", headers: { Cookie: jar.header(), "Content-Type": "application/json", ...h },
      }), CONTACTS, setup);
    const behind = { Host: "localhost:3000", "X-Forwarded-Host": "app.example.com", Origin: "https://app.example.com" };
    expect([(await proxyApiRequest(form, CONTACTS, harness.setup)).status,
      (await byHost({ Host: "127.0.0.1:3218", Origin: "http://127.0.0.1:3218", "Sec-Fetch-Site": "same-origin" })).status,
      (await byHost({ Host: "127.0.0.1:3218", Origin: "http://localhost:3218" })).status,
      (await byHost(behind)).status, (await byHost(behind, httpsSetup(harness))).status]).toEqual([400, 200, 403, 403, 200]);

    harness.apiCalls.length = 0;
    for (const p of DENY) expect((await go("GET", p)).status, p).toBe(404);
    for (const m of ["PATCH", "HEAD", "OPTIONS"]) expect((await go(m, "v1/crm/deals")).status, m).toBe(404);
    for (const [m, p] of [["POST", "v1/actions"], ["POST", "v1/actions/x-1"], ["GET", "v1/actions/x-1/result"],
      ["GET", "v1/wallet/top-ups"], ["POST", "v1/wallet/top-ups"], ["POST", "v1/wallet"],
      ["PUT", "v1/exports"], ["POST", "v1/exports/x-1/files/contacts"], ["PUT", "v1/exports/x-1/files/contacts"],
      ["DELETE", "v1/exports/x-1"]] as const) {
      expect((await go(m, p, m === "GET" ? undefined : {}, { "Idempotency-Key": "k-d", Origin: ORIGIN })).status, `${m} ${p}`).toBe(404);
    }
    for (const p of ("v1/browser-runner/claim v1/browser-runner/runs/r-1/finish browser-runner/v1/claim " +
      "v1/browsers v1/browser/.. v1/browser/runs/r-1/..").split(" ")) {
      expect((await go("POST", p, {}, { Origin: ORIGIN })).status, p).toBe(404);
    }
    expect(harness.apiCalls).toHaveLength(0);
    for (const p of GETS) {
      expect([(await go("GET", p)).status, harness.apiCalls.at(-1)!.url, harness.apiCalls.at(-1)!.init.method], p)
        .toEqual([200, `${API_URL}/${p}`, "GET"]);
    }
    for (const p of POSTS) {
      const k = `k-${p.split("/").at(-1)}`, r = await go("POST", p, { x: 1 }, { "Idempotency-Key": k, Origin: ORIGIN });
      const s = harness.apiCalls.at(-1)!;
      expect([r.status, s.init.method, s.url, hdr(s, "idempotency-key")], p).toEqual([200, "POST", `${API_URL}/${p}`, k]);
    }
    const putH = { Origin: ORIGIN, "Idempotency-Key": "k-put" }, settings = { enabled: true, expectedRevision: 2 };
    for (const [p, b] of [["v1/business", { expectedRevision: 1, changes: { currency: "EUR" } }],
      ["v1/agents/followup/settings", settings], ["v1/browser/settings", { enabled: true }]] as const) {
      const r = await go("PUT", p, b, putH), s = harness.apiCalls.at(-1)!;
      expect([r.status, s.url, s.init.method, hdr(s, "idempotency-key"), sentBody(s)], p)
        .toEqual([200, `${API_URL}/${p}`, "PUT", "k-put", b]);
    }
    expect([(await go("PUT", "v1/agents/followup/settings", "enabled=true", { "Content-Type": "text/plain" })).status,
      (await go("PUT", "v1/agents/followup/settings", {}, { Origin: "https://evil.example" })).status,
      (await go("DELETE", "v1/members/m-1", undefined, { "Idempotency-Key": "k" })).status,
      harness.apiCalls.at(-1)!.init.method]).toEqual([400, 403, 200, "DELETE"]);

    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x80, 0x0a]);
    harness.api = async (call) => {
      const r = await origApi(call);
      return r.status === 401 ? r : new Response(new Blob([pdf], { type: "application/pdf" }), { headers: {
        "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="2026-09-001.pdf"',
        "X-Content-Type-Options": "nosniff",
      } });
    };
    const dl = await go("GET", "v1/browser/runs/r-1/artifacts/a-1"), anon = new Request(`${ORIGIN}/api/v1/crm/deals`);
    harness.api = boomApi;
    expect([dl.status, new Uint8Array(await dl.arrayBuffer()), dl.headers.get("content-type"), dl.headers.get("content-disposition"),
      dl.headers.get("x-content-type-options"), dl.headers.get("cache-control"),
      (await proxyApiRequest(anon, ["v1", "crm", "deals"], null)).status,
      (await proxyApiRequest(anon, ["v1", "crm", "deals"], UNSET)).status, (await go("GET", "v1/crm/deals")).status])
      .toEqual([200, pdf, "application/pdf", 'attachment; filename="2026-09-001.pdf"', "nosniff", "no-store", 503, 503, 502]);
  });

  it("enforces bounded body reader, 64/256 KiB limits, live env, and media routes (IM-22)", async () => {
    const LIMIT = 1024;
    const read = (body: BodyInit | null, headers: Record<string, string> = {},
      extra: Partial<Parameters<typeof readBoundedBody>[1]> = {}) =>
      readBoundedBody(new Request(`${ORIGIN}/api/x`, { method: "POST", body, headers, duplex: "half" } as RequestInit),
        { maxBytes: LIMIT, deadlineMs: 1000, ...extra });
    const bOver = chunkedBody(chunks(4, 512)), t0 = manualTimer();
    expect([await read(bOver.stream, { "Content-Length": "2048" }, { timer: t0.start }), bOver.state.pulls, t0.timer.started])
      .toEqual([{ ok: false, reason: "too_large" }, 0, []]);
    for (const v of ["12abc", "-1", "1, 1", ""]) {
      const b = chunkedBody(chunks(1, 10));
      expect([await read(b.stream, { "Content-Length": v }), b.state.pulls], v).toEqual([{ ok: false, reason: "failed" }, 0]);
    }
    for (const h of [{}, { "Content-Length": "10" }] as Record<string, string>[]) {
      const b = chunkedBody(chunks(10, 300)), t = manualTimer();
      expect([await read(b.stream, h, { timer: t.start }), b.state.cancelled, b.state.served, t.timer.cleared])
        .toEqual([{ ok: false, reason: "too_large" }, true, 4, 1]);
    }
    const exact = chunkedBody(chunks(4, 256)), t1 = manualTimer(), bRes = await read(exact.stream, {}, { timer: t1.start });
    const decl = await read("a".repeat(LIMIT), { "Content-Length": String(LIMIT) });
    expect([bRes.ok && bRes.bytes.byteLength === LIMIT && bRes.bytes.every((b) => b === 0x61), exact.state.cancelled,
      t1.timer.started, t1.timer.cleared, decl.ok && decl.bytes.byteLength, await read("a".repeat(LIMIT + 1))])
      .toEqual([true, false, [1000], 1, LIMIT, { ok: false, reason: "too_large" }]);
    for (const body of [null, ""]) { const e = await read(body); expect(e.ok && e.bytes.byteLength).toBe(0); }
    const bSlow = chunkedBody(chunks(2, 100), "stall"), t2 = manualTimer();
    const bPend = read(bSlow.stream, {}, { deadlineMs: 5000, timer: t2.start });
    await settle(); expect([bSlow.state.served, bSlow.state.cancelled]).toEqual([2, false]); t2.timer.fire();
    const real = chunkedBody([], "stall"), ab = chunkedBody(chunks(1, 100), "stall"), ac = new AbortController();
    const w = read(ab.stream, {}, { signal: ac.signal }); await settle(); ac.abort();
    expect([await bPend, bSlow.state.cancelled, t2.timer.started, await read(real.stream, {}, { deadlineMs: 20 }), real.state.cancelled,
      await read(chunkedBody(chunks(2, 100), "fail").stream), await w, ab.state.cancelled]).toEqual([
      { ok: false, reason: "timeout" }, true, [5000], { ok: false, reason: "timeout" }, true,
      { ok: false, reason: "failed" }, { ok: false, reason: "failed" }, true]);
    const gone = chunkedBody(chunks(1, 100));
    expect([await read(gone.stream, {}, { signal: AbortSignal.abort() }), gone.state.cancelled])
      .toEqual([{ ok: false, reason: "failed" }, true]);

    const { harness, jar, go } = await signedIn();
    const stProxy = (body: ReadableStream<Uint8Array>, h: Record<string, string> = {}, p = "v1/crm/contacts",
      cookie = jar.header(), setup = harness.setup, opts?: Parameters<typeof proxyApiRequest>[3]) => proxyApiRequest(
      new Request(`${ORIGIN}/api/${p}`, {
        method: "POST", body, duplex: "half", headers: { Cookie: cookie, "Content-Type": "application/json", ...h },
      } as RequestInit), p.split("/"), setup, opts);
    const over = chunkedBody(chunks(64, 4096)), r413 = await stProxy(over.stream), big = chunkedBody(chunks(64, 4096));
    expect([r413.status, await errCode(r413), r413.headers.get("cache-control"), over.state.cancelled, over.state.served,
      (await stProxy(big.stream, { "Content-Length": String(64 * 1024 + 1) })).status, big.state.pulls, harness.apiCalls.length,
      (await stProxy(chunkedBody(chunks(16, 4096)).stream)).status, (harness.apiCalls[0]!.init.body as Uint8Array).byteLength])
      .toEqual([413, "ValidationFailed", "no-store", true, 17, 413, 0, 0, 200, 64 * 1024]);
    const sReq = (p: string, total: number) =>
      stProxy(chunkedBody(chunks(total / 4096, 4096)).stream, { "Idempotency-Key": "k-apply", Origin: ORIGIN }, p);
    const apply = "v1/document-intake/jobs/j-1/apply", discard = "v1/document-intake/jobs/j-1/discard";
    const exp = await signedIn({ ttlSeconds: 60 });
    const ref = await stProxy(chunkedBody(chunks(64, 4096)).stream, {}, "v1/crm/contacts", exp.jar.header(), exp.harness.setup);
    expect([(await sReq(apply, 128 * 1024)).status, (await sReq(apply, 320 * 1024)).status,
      (await sReq(discard, 128 * 1024)).status, ref.status, hasAuthCk(ref)]).toEqual([200, 413, 413, 413, true]);
    const slow = chunkedBody(chunks(1, 10), "stall"), { timer, start } = manualTimer();
    const pending = stProxy(slow.stream, {}, "v1/crm/contacts", jar.header(), harness.setup, { timer: start });
    while (slow.state.pulls === 0) await settle();
    timer.fire(); const late = await pending;
    expect([late.status, await errCode(late), timer.started, slow.state.cancelled,
      (await stProxy(chunkedBody(chunks(1, 10), "fail").stream)).status]).toEqual([408, "ValidationFailed", [15_000], true, 400]);

    const live = { ZS_API_URL: "http://localhost:8787/", SUPABASE_URL: "https://abcd.supabase.co/", SUPABASE_ANON_KEY: ANON_KEY };
    expect([liveSetupFromEnv(live), liveSetupFromEnv({ ...live, DASHBOARD_TRUST_PROXY: "1" }), liveSetupFromEnv({}),
      liveSetupFromEnv({ NEXT_PUBLIC_API_URL: "http://localhost:8787", NEXT_PUBLIC_SUPABASE_URL: "https://abcd.supabase.co" })]).toEqual([
      { ok: true, config: { apiUrl: "http://localhost:8787", supabaseUrl: "https://abcd.supabase.co",
        supabaseAnonKey: ANON_KEY, trustProxy: false } },
      expect.objectContaining({ ok: true, config: expect.objectContaining({ trustProxy: true }) }), null, null]);
    for (const env of [{ ZS_API_URL: live.ZS_API_URL }, { ...live, SUPABASE_URL: "" },
      { ...live, SUPABASE_URL: "ftp://abcd.supabase.co" }, { ...live, SUPABASE_ANON_KEY: "short" }]) {
      expect(liveSetupFromEnv(env), JSON.stringify(env)).toMatchObject({ ok: false });
    }
    for (const p of ["v1/media/assets", "v1/media/assets/a-1/content", "v1/media/variants", "v1/media/variants/v-1/content"]) {
      expect((await go("GET", p)).status, p).toBe(200);
    }
    const rej = await go("POST", "v1/media/variants/v-1/reject", { sha256: "a".repeat(64) }, { "Idempotency-Key": "k-r", Origin: ORIGIN });
    expect([(await go("GET", "v1/media")).status, rej.status, harness.apiCalls.at(-1)!.url, rej.headers.get("x-content-type-options")])
      .toEqual([404, 200, `${API_URL}/v1/media/variants/v-1/reject`, "nosniff"]);
    const up = (body: BodyInit, type: string, extra: Record<string, string> = {}, p = "v1/media/assets") => proxyApiRequest(
      new Request(`${ORIGIN}/api/${p}`, {
        method: "POST", body, headers: { Cookie: jar.header(), "Content-Type": type, "Idempotency-Key": "k-up", Origin: ORIGIN, ...extra },
      }), p.split("/"), harness.setup);
    const bytes = new Uint8Array(200 * 1024).fill(7);
    expect((await up(bytes, "image/png")).status).toBe(200);
    const sent = harness.apiCalls.at(-1)!;
    expect([sent.url, hdr(sent, "content-type"), hdr(sent, "idempotency-key"), new Uint8Array(sent.init.body as ArrayBuffer)])
      .toEqual([`${API_URL}/v1/media/assets`, "image/png", "k-up", bytes]);
    const before = harness.apiCalls.length;
    for (const t of ["text/plain", "image/svg+xml", "multipart/form-data; boundary=x", "application/json", "image/png; charset=x"]) {
      expect((await up("x", t)).status, t).toBe(400);
    }
    expect([(await up("x", "image/png", {}, "v1/media/variants")).status,
      (await up("x", "image/png", { "Content-Length": String(10 * 1024 * 1024 + 1) })).status,
      (await up("x", "image/png", { Origin: "https://evil.example" })).status, harness.apiCalls.length])
      .toEqual([400, 413, 403, before]);
  });
});
