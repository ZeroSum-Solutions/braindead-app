// M5 Google client (G-1, G-2, G-6, G-8, G-9, G-10) against the in-process fake Google.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createGoogleClient, GOOGLE_DEFAULT_API_BASE_URL, GOOGLE_DEFAULT_OAUTH_BASE_URL, GOOGLE_DEFAULT_TOKEN_BASE_URL,
  GoogleRequestFailed, googleClientConfigSchema, pkceChallenge, pkceVerifier,
  type ConfiguredGoogleClient, type GoogleClientConfig,
} from "../../src/index.js";
import { createFakeGoogle, googleApiError, type FakeGoogle, type FakeGoogleBehaviour, type FakeGoogleEndpoint } from "./fake-google.js";

const START = Date.parse("2026-10-20T09:00:00.000Z"), HOUR = 3_600_000;
const REDIR = "https://api.haldenrowe.example/oauth/google/callback";
const SCOPE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email openid";
const clock = (() => {
  let at = START;
  return { now: () => new Date(at), set: (v: number) => { at = v; }, advance: (ms: number) => { at += ms; } };
})();
const iso = (ms: number) => new Date(ms).toISOString(), ver = () => pkceVerifier(randomBytes(32).toString("hex"), randomUUID());
const timed = (id: string, s: number, min = 30, extra: Record<string, unknown> = {}) =>
  ({ id, start: { dateTime: iso(s) }, end: { dateTime: iso(s + min * 60_000) }, ...extra });
let google: FakeGoogle, calSeq = 0;
beforeAll(async () => { google = await createFakeGoogle({ clock }); });
afterAll(async () => { await google?.close(); });

type Fetch = (input: string, init: RequestInit) => Promise<Response>;
const client = (over: Partial<GoogleClientConfig> = {}, fetchImpl?: Fetch): ConfiguredGoogleClient =>
  createGoogleClient({ config: google.clientConfig({ redirectUrl: REDIR, ...over }), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
const freshCal = () => google.calendar(`cal-${++calSeq}@group.calendar.test`);
const win = (calendarId = "primary", s = START, e = START + HOUR) => ({ calendarId, timeMin: iso(s), timeMax: iso(e) });
const fail = async (p: Promise<unknown>, exp?: Record<string, unknown>) => {
  const out = await p.then(() => null, (e: unknown) => e);
  expect(out).toBeInstanceOf(GoogleRequestFailed);
  if (exp) expect(out).toMatchObject(exp);
  return out as GoogleRequestFailed;
};
const exch = (opts: Omit<Parameters<FakeGoogle["registerCode"]>[0], "codeChallenge"> = {}, over: Partial<GoogleClientConfig> = {}) => {
  const v = ver();
  return client(over).exchangeCode({ code: google.registerCode({ codeChallenge: pkceChallenge(v), ...opts }), codeVerifier: v });
};

describe("Google client (G-1, G-2, G-6, G-8..G-10)", () => {
  it("consent URL, redirect flow, code exchange, PKCE, single-use, expiry, redirect URI and id_token", async () => {
    const v = ver(), ch = pkceChallenge(v), url = new URL(client().authorizeUrl({ state: "zgs1.state-value", codeChallenge: ch }));
    expect([`${url.origin}${url.pathname}`, Object.fromEntries(url.searchParams), url.toString().includes(google.clientSecret)]).toEqual([
      `${google.baseUrl}/o/oauth2/v2/auth`, { client_id: google.clientId, redirect_uri: REDIR, response_type: "code",
        scope: "openid email https://www.googleapis.com/auth/calendar.events", access_type: "offline", prompt: "consent",
        include_granted_scopes: "true", state: "zgs1.state-value", code_challenge: ch, code_challenge_method: "S256" }, false]);
    const gmail = ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.metadata"];
    const cu = new URL(client({ scopes: gmail }).authorizeUrl({ state: "s", codeChallenge: "c",
      loginHint: "owner-a@zerosum-solutions.com", hostedDomain: "zerosum-solutions.com" }));
    expect([cu.searchParams.get("scope"), cu.searchParams.get("login_hint"), cu.searchParams.get("hd"),
      cu.searchParams.has("include_granted_scopes"), url.searchParams.has("login_hint"), url.searchParams.has("hd")])
      .toEqual([gmail.join(" "), "owner-a@zerosum-solutions.com", "zerosum-solutions.com", false, false, false]);
    expect(() => client({ scopes: [] })).toThrow();
    const real = createGoogleClient({ config: { clientId: "id", clientSecret: "secret", redirectUrl: REDIR } });
    expect([real.config.oauthBaseUrl, real.config.tokenBaseUrl, real.config.apiBaseUrl,
      /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/.test(real.authorizeUrl({ state: "s", codeChallenge: "c" })),
      client({ oauthBaseUrl: `${google.baseUrl}//` }).authorizeUrl({ state: "s", codeChallenge: "c" }).startsWith(
        `${google.baseUrl}/o/oauth2/v2/auth?`)]).toEqual([GOOGLE_DEFAULT_OAUTH_BASE_URL,
      GOOGLE_DEFAULT_TOKEN_BASE_URL, GOOGLE_DEFAULT_API_BASE_URL, true, true]);
    const wk = client({ redirectUrl: undefined });
    expect(() => wk.authorizeUrl({ state: "s", codeChallenge: "c" })).toThrow(/redirectUrl/);
    await expect(wk.exchangeCode({ code: "x", codeVerifier: "y" })).rejects.toThrow(/redirectUrl/);

    const ok = await fetch(client().authorizeUrl({ state: "st-1", codeChallenge: ch }), { redirect: "manual" });
    const back = new URL(ok.headers.get("location")!);
    expect([ok.status, `${back.origin}${back.pathname}`, back.searchParams.get("state")]).toEqual([302, REDIR, "st-1"]);
    expect((await client().exchangeCode({ code: back.searchParams.get("code")!, codeVerifier: v })).refreshToken).toMatch(/^fake-rt\./);
    google.setConsent({ deny: true });
    try {
      const db = new URL((await fetch(client().authorizeUrl({ state: "st-2", codeChallenge: ch }), { redirect: "manual" }))
        .headers.get("location")!);
      expect([db.searchParams.get("error"), db.searchParams.get("state"), db.searchParams.has("code")])
        .toEqual(["access_denied", "st-2", false]);
    } finally { google.setConsent({}); }

    const code = google.registerCode({ codeChallenge: ch, redirectUri: REDIR, email: "owner@haldenrowe.example" });
    const before = google.requests.length, grant = await client().exchangeCode({ code, codeVerifier: v });
    const sent = google.requests.slice(before), st = google.grants().find((g) => g.refreshToken === grant.refreshToken)!;
    expect([sent.length, sent[0]!.endpoint, sent[0]!.method, sent[0]!.path, sent[0]!.headers["content-type"],
      sent[0]!.headers.authorization, sent[0]!.form]).toEqual([1, "token", "POST", "/token", "application/x-www-form-urlencoded",
      undefined, { code, client_id: google.clientId, client_secret: google.clientSecret, redirect_uri: REDIR,
        grant_type: "authorization_code", code_verifier: v }]);
    expect(grant).toEqual({ accessToken: st.accessTokens[0], expiresInSeconds: 3599,
      refreshToken: st.refreshToken, scope: SCOPE, email: "owner@haldenrowe.example" });

    const c2 = google.registerCode({ codeChallenge: ch, redirectUri: REDIR });
    await fail(client().exchangeCode({ code: c2, codeVerifier: ver() }), { code: "invalid_grant", retry: false, status: 400 });
    await fail(client().exchangeCode({ code: c2, codeVerifier: "" }), { code: "invalid_grant", retry: false });
    await expect(client().exchangeCode({ code: c2, codeVerifier: v })).resolves.toMatchObject({ refreshToken: expect.any(String) });
    await fail(client().exchangeCode({ code: c2, codeVerifier: v }), { code: "invalid_grant", retry: false });
    const exp = google.registerCode({ codeChallenge: ch, redirectUri: REDIR }); clock.advance(11 * 60_000);
    try { await fail(client().exchangeCode({ code: exp, codeVerifier: v }), { code: "invalid_grant", retry: false }); }
    finally { clock.set(START); }
    await fail(client().exchangeCode({ code: "fake-code.unknown", codeVerifier: v }), { code: "invalid_grant" });
    await fail(exch({ redirectUri: REDIR }, { redirectUrl: "https://api.haldenrowe.example/elsewhere" }),
      { code: "redirect_uri_mismatch", retry: false });
    await fail(exch({}, { clientSecret: "bad" }), { code: "invalid_client", retry: false, status: 401 });

    const noRt = await exch({ refreshToken: false }), narrow = "openid https://www.googleapis.com/auth/userinfo.email";
    expect([noRt.refreshToken, noRt.accessToken.startsWith("fake-at."), (await exch({ scope: narrow })).scope])
      .toEqual([null, true, narrow]);
    for (const [opts, email] of [[{ email: "a@b.example" }, "a@b.example"], [{ email: "a@b.example", emailVerified: false }, null],
      [{ email: null }, null], [{ idToken: false }, null]] as const) expect((await exch(opts)).email).toBe(email);
    const enc = (val: unknown) => Buffer.from(JSON.stringify(val)).toString("base64url"), hdr = enc({ alg: "none" });
    for (const [tok, email] of [
      [`${hdr}.${enc({ aud: google.clientId, email: "ok@b.example", email_verified: true })}.sig`, "ok@b.example"],
      [`${hdr}.${enc({ aud: [google.clientId, "other"], email: "list@b.example" })}.sig`, "list@b.example"],
      [`${hdr}.${enc({ aud: "someone-else", email: "x@b.example", email_verified: true })}.sig`, null],
      [`${hdr}.${enc({ aud: google.clientId, email: "x@b.example", email_verified: "false" })}.sig`, null],
      [`${hdr}.${enc({ aud: google.clientId, email: 42 })}.sig`, null], [`${hdr}.not-json!.sig`, null], ["only.two", null],
    ] as const) {
      google.failNext("token", { status: 200, body: { access_token: "fake-at.x", expires_in: 3599,
        refresh_token: "fake-rt.x", scope: "openid", id_token: tok } });
      expect((await client().exchangeCode({ code: "c", codeVerifier: "v" })).email).toBe(email);
    }
  });

  it("refreshes, revokes, pages lists, follows deltas, expands recurrences, filters fields, caps 4 MiB", async () => {
    const { refreshToken: rt, grantId } = google.issueGrant(), fresh = await client({ redirectUrl: undefined }).refreshAccessToken(rt);
    expect([google.requests.at(-1)!.form, google.requests.at(-1)!.grantId, fresh]).toEqual([
      { refresh_token: rt, grant_type: "refresh_token", client_id: google.clientId, client_secret: google.clientSecret }, grantId,
      { accessToken: google.grants().find((g) => g.id === grantId)!.accessTokens[1], expiresInSeconds: 3599 }]);
    await expect(client().listEvents(fresh.accessToken, win(freshCal().id))).resolves.toMatchObject({ items: [] });
    await client().revoke(rt);
    expect(google.requestsTo("revoke").at(-1)!.form).toEqual({ token: rt });
    await fail(client().refreshAccessToken(rt), { code: "invalid_grant", retry: false, status: 400 });
    await fail(client().listEvents(fresh.accessToken, win(freshCal().id)), { code: "google_401_autherror", retry: false, status: 401 });
    await expect(client().revoke(rt)).resolves.toBeUndefined();
    await expect(client().revoke("fake-rt.never-issued")).resolves.toBeUndefined();
    const g2 = google.issueGrant(); google.revokeGrant(g2.refreshToken);
    await fail(client().refreshAccessToken(g2.refreshToken), { code: "invalid_grant" });
    google.failNext("revoke", { status: 503 }, { status: 400, body: { error: "invalid_request" } }, { status: 429 }, "drop");
    for (const exp of [{ code: "google_503_temporarily_unavailable", retry: true, status: 503 }, { code: "invalid_request", retry: false },
      { code: "google_429_rate_limit_exceeded", retry: true }, { code: "google_network", retry: true, status: null }])
      await fail(client().revoke("fake-rt.x"), exp);

    const cal = freshCal(), { accessToken: at } = google.issueGrant(), gc = client();
    for (let i = 0; i < 5; i++) cal.put(timed(`event${i}`, START + i * HOUR));
    cal.put(timed("outside", START + 30 * 24 * HOUR)); cal.put(timed("before", START - 3 * HOUR)); google.setPageSize(2);
    try {
      const w = win(cal.id, START - HOUR, START + 24 * HOUR);
      let page = await gc.listEvents(at, w); const pages = [page];
      while (page.nextPageToken) {
        expect(page.nextSyncToken).toBeNull(); page = await gc.listEvents(at, { ...w, pageToken: page.nextPageToken }); pages.push(page);
      }
      const sent = google.requestsTo("list").slice(-3);
      expect([pages.map((p) => p.items.length), pages.flatMap((p) => p.items.map((i) => i.id)), sent[0]!.path, sent[0]!.query,
        sent[1]!.query.pageToken, sent[0]!.headers.authorization]).toEqual([[2, 2, 1],
        ["event0", "event1", "event2", "event3", "event4"], `/calendar/v3/calendars/${encodeURIComponent(cal.id)}/events`,
        { singleEvents: "true", maxResults: "250", showDeleted: "true", timeMin: w.timeMin, timeMax: w.timeMax },
        pages[0]!.nextPageToken, `Bearer ${at}`]);
    } finally { google.setPageSize(2500); }

    const inc = freshCal(); inc.put(timed("keepme", START + HOUR)); inc.put(timed("dropme", START + 2 * HOUR));
    const full = await gc.listEvents(at, win(inc.id, START, START + 24 * HOUR));
    inc.remove("dropme"); inc.put(timed("newone", START + 3 * HOUR, 60, { transparency: "transparent" }));
    const delta = await gc.listEvents(at, { calendarId: inc.id, syncToken: full.nextSyncToken! });
    expect([delta.items, google.requestsTo("list").at(-1)!.query,
      await gc.listEvents(at, { calendarId: inc.id, syncToken: delta.nextSyncToken! })]).toEqual([[
      { id: "dropme", status: "cancelled", start: { dateTime: iso(START + 2 * HOUR) },
        end: { dateTime: iso(START + 2 * HOUR + 1_800_000) } },
      { id: "newone", status: "confirmed", transparency: "transparent", start: { dateTime: iso(START + 3 * HOUR) },
        end: { dateTime: iso(START + 4 * HOUR) } }],
    { singleEvents: "true", maxResults: "250", showDeleted: "true", syncToken: full.nextSyncToken },
    { items: [], nextPageToken: null, nextSyncToken: delta.nextSyncToken }]);

    const rec = freshCal(); rec.put(timed("weekly", START, 60, { recurrence: { everyMs: 7 * 24 * HOUR, count: 3 } }));
    rec.put(timed("gone", START + HOUR)); rec.remove("gone");
    const exp = await gc.listEvents(at, win(rec.id, START - HOUR, START + 10 * 24 * HOUR));
    expect([exp.items.map((i) => [i.id, i.status]), exp.items[1]!.start]).toEqual([
      [["weekly_0", "confirmed"], ["weekly_1", "confirmed"], ["gone", "cancelled"]], { dateTime: iso(START + 7 * 24 * HOUR) }]);
    google.expireSyncTokens(inc.id);
    await fail(gc.listEvents(at, { calendarId: inc.id, syncToken: delta.nextSyncToken! }),
      { code: "sync_token_expired", retry: false, status: 410 });
    google.failNext("list", { status: 410, reason: "deleted" });
    await fail(gc.listEvents(at, win(inc.id)), { code: "google_410_deleted", retry: false });
    const again = await gc.listEvents(at, win(inc.id));
    await expect(gc.listEvents(at, { calendarId: inc.id, syncToken: again.nextSyncToken! })).resolves.toMatchObject({ items: [] });

    google.failNext("list", { status: 200, body: { kind: "calendar#events", nextSyncToken: "sync-1", items: [
      { id: "full", status: "confirmed", transparency: "opaque", eventType: "default", summary: "Private", description: "x",
        start: { dateTime: "2026-10-21T10:00:00Z", timeZone: "Europe/London", extra: 1 }, end: { dateTime: "2026-10-21T11:00:00Z" },
        attendees: [{ email: "me@x.example", self: true, responseStatus: "declined" }, "junk", { self: "yes" }],
        extendedProperties: { private: { zs_booking: "b1", count: 3 }, shared: { s: "x" } } },
      { id: "allday", start: { date: "2026-10-22" }, end: { date: "2026-10-23" }, status: 7 }, { id: 42 }, { summary: "no id" },
      "str", null,
    ] } });
    expect(await gc.listEvents(at, win())).toEqual({ items: [
      { id: "full", status: "confirmed", transparency: "opaque", eventType: "default",
        start: { dateTime: "2026-10-21T10:00:00Z", timeZone: "Europe/London" }, end: { dateTime: "2026-10-21T11:00:00Z" },
        attendees: [{ self: true, responseStatus: "declined" }, {}], extendedProperties: { private: { zs_booking: "b1" } } },
      { id: "allday", start: { date: "2026-10-22" }, end: { date: "2026-10-23" } }], nextPageToken: null, nextSyncToken: "sync-1" });
    google.failNext("list", { status: 200, body: { nextSyncToken: "s" } }, { status: 200, body: { items: "nope" } },
      { status: 200, body: "<html>" }, { huge: 4 * 1024 * 1024 - 64 }, { huge: 4 * 1024 * 1024 + 1 });
    expect(await gc.listEvents(at, win())).toEqual({ items: [], nextPageToken: null, nextSyncToken: "s" });
    await fail(gc.listEvents(at, win()), { code: "google_unreadable_response", retry: true, status: 200 });
    await fail(gc.listEvents(at, win()), { code: "google_unreadable_response", retry: true });
    await expect(gc.listEvents(at, win())).resolves.toMatchObject({ items: [] });
    await fail(gc.listEvents(at, win()), { code: "google_response_too_large", retry: false });
    const enc = google.calendar("team/room #1@group.calendar.test"); enc.put(timed("roomevt", START));
    expect([(await gc.listEvents(at, win(enc.id))).items.map((i) => i.id), google.requestsTo("list").at(-1)!.path])
      .toEqual([["roomevt"], "/calendar/v3/calendars/team%2Froom%20%231%40group.calendar.test/events"]);
    clock.advance(HOUR);
    try { await fail(gc.listEvents(at, win()), { code: "google_401_autherror", retry: false }); } finally { clock.set(START); }
  });

  it("inserts idempotently, manages watch channels, classifies errors, redacts secrets and validates config", async () => {
    const newEv = () => ({ id: randomUUID().replace(/-/g, ""), summary: "Booked", start: iso(START + 2 * HOUR),
      end: iso(START + 3 * HOUR), privateProperties: { zs_booking: randomUUID(), zs_tenant: randomUUID() } });
    const cal = freshCal(), { accessToken: at } = google.issueGrant(), input = newEv();
    expect(await client().insertEvent(at, cal.id, input)).toBe("created");
    expect([google.requestsTo("insert").at(-1)!.json, await client().insertEvent(at, cal.id, input), cal.events().length]).toEqual([
      { id: input.id, summary: "Booked", start: { dateTime: input.start }, end: { dateTime: input.end },
        transparency: "opaque", extendedProperties: { private: input.privateProperties } }, "exists", 1]);
    await fail(client().insertEvent(at, "primary", { ...newEv(), id: "UPPER-case" }),
      { code: "google_400_invalid", retry: false, status: 400 });
    google.failNext("insert", { status: 500 }, { status: 429 },
      { status: 403, reason: "rateLimitExceeded" }, { status: 403, reason: "forbidden" }, "drop");
    for (const exp of [{ code: "google_500_backenderror", retry: true }, { code: "google_429_ratelimitexceeded", retry: true },
      { code: "google_403_ratelimitexceeded", retry: true }, { code: "google_403_forbidden", retry: false },
      { code: "google_network", retry: true }]) await fail(client().insertEvent(at, "primary", newEv()), exp);

    const rec: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const hook = createServer((req, res) => {
      const c: Buffer[] = []; req.on("data", (d: Buffer) => c.push(d));
      req.on("end", () => { rec.push({ headers: req.headers, body: Buffer.concat(c).toString("utf8") }); res.writeHead(200).end(); });
    });
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", () => r()));
    try {
      const address = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/webhooks/google/calendar`;
      const wc = freshCal(), chId = randomUUID();
      const opened = await client().watch(at, { calendarId: wc.id, channelId: chId, address, token: "channel-token-value" });
      const ch = google.channel(chId)!;
      expect([opened, google.requestsTo("watch").at(-1)!.json, await google.notify(chId), ...(await google.notifyCalendar(wc.id)),
        rec.map((r) => [r.headers["x-goog-resource-state"], r.headers["x-goog-message-number"]]), rec[0]!.body])
        .toEqual([{ resourceId: ch.resourceId, expiresAt: START + 7 * 24 * HOUR },
          { id: chId, type: "web_hook", address, token: "channel-token-value" }, 200, 200, [["sync", "1"], ["exists", "2"]], ""]);
      expect(rec[0]!.headers).toMatchObject({ "x-goog-channel-id": chId,
        "x-goog-channel-token": "channel-token-value", "x-goog-resource-id": ch.resourceId });
      await client().stopChannel(at, { channelId: chId, resourceId: opened.resourceId });
      expect(google.channel(chId)!.stopped).toBe(true); await expect(google.notify(chId)).rejects.toThrow(/closed/);
      await expect(client().stopChannel(at, { channelId: chId, resourceId: opened.resourceId })).resolves.toBeUndefined();
      await expect(client().stopChannel(at, { channelId: randomUUID(), resourceId: "nope" })).resolves.toBeUndefined();
      const dup = { calendarId: "primary", channelId: randomUUID(), address: "https://api.haldenrowe.example/w", token: "t" };
      await client().watch(at, dup); await fail(client().watch(at, dup), { code: "google_400_channelidnotunique", retry: false });
      google.failNext("stop", { status: 502 }, { status: 401 });
      await fail(client().stopChannel(at, { channelId: dup.channelId, resourceId: "r" }), { code: "google_502_backenderror", retry: true });
      await fail(client().stopChannel(at, { channelId: dup.channelId, resourceId: "r" }), { code: "google_401_autherror", retry: false });
      google.failNext("watch", { status: 200, body: { resourceId: "r1", expiration: 1_800_000_000_000 } },
        { status: 200, body: { resourceId: "r1" } }, { status: 200, body: { resourceId: "r".repeat(256), expiration: "1" } },
        { status: 200, body: { resourceId: "r1", expiration: "soon" } });
      await expect(client().watch(at, dup)).resolves.toEqual({ resourceId: "r1", expiresAt: 1_800_000_000_000 });
      for (let i = 0; i < 3; i++) await fail(client().watch(at, dup), { code: "google_unreadable_response" });
    } finally { await new Promise<void>((r) => hook.close(() => r())); }

    for (const [b, exp] of [
      [{ status: 400, body: { error: "invalid_grant", error_description: "Bad Request" } }, { code: "invalid_grant", retry: false }],
      [{ status: 401, body: { error: "unauthorized_client" } }, { code: "unauthorized_client", retry: false }],
      [{ status: 400, body: "not json" }, { code: "google_400", retry: false }],
      [{ status: 403, body: { error: "access_denied" } }, { code: "google_403_access_denied", retry: false }],
      [{ status: 429 }, { code: "google_429_rate_limit_exceeded", retry: true }],
      [{ status: 500 }, { code: "google_500_internal_failure", retry: true }],
      [{ status: 503, body: "" }, { code: "google_503", retry: true }],
      [{ status: 302, headers: { location: "https://elsewhere.example/" } }, { code: "google_302_server_error", retry: false }],
      [{ status: 200, body: { access_token: "fake-at.x" } }, { code: "google_unreadable_response", retry: true }],
      [{ huge: 64 * 1024 + 1 }, { code: "google_response_too_large", retry: false }], ["drop", { code: "google_network", retry: true }],
    ] as Array<[FakeGoogleBehaviour, { code: string; retry: boolean }]>) {
      google.failNext("token", b); await fail(client().refreshAccessToken("fake-rt.x"), exp);
    }
    const closed = await createFakeGoogle({ clock }), deadUrl = closed.baseUrl; await closed.close();
    await fail(client({ tokenBaseUrl: deadUrl }).refreshAccessToken("fake-rt.x"), { code: "google_network", retry: true, status: null });
    const ac = new AbortController(); let rel!: () => void;
    google.failNext("list", { hold: new Promise<void>((r) => { rel = r; }), reached: () => ac.abort() });
    const g = google.issueGrant();
    await fail(client().listEvents(g.accessToken, win(), { signal: ac.signal }), { code: "google_network", retry: true }); rel();
    const inits: Array<[string, RequestInit]> = [], gc = client({}, (i, init) => { inits.push([i, init]); return fetch(i, init); });
    await gc.refreshAccessToken(g.refreshToken); await gc.listEvents(g.accessToken, win()); await gc.revoke(g.refreshToken);
    expect(inits.map(([i, init]) => [new URL(i).pathname, init.method, init.redirect]))
      .toEqual([["/token", "POST", "manual"], ["/calendar/v3/calendars/primary/events", "GET", "manual"], ["/revoke", "POST", "manual"]]);
    const secrets = [g.refreshToken, g.accessToken, google.clientSecret, "fake-sync.secretish"], echo = secrets.join(" ");
    for (const ep of ["token", "revoke", "list", "insert", "watch", "stop"] as FakeGoogleEndpoint[])
      google.failNext(ep, { status: 400, body: { error: g.refreshToken, error_description: echo } },
        { status: 500, body: googleApiError(500, g.accessToken, echo) },
        { status: 403, body: { error: { errors: [{ reason: google.clientSecret }], status: g.refreshToken, message: echo } } });
    const calls = [() => gc.refreshAccessToken(g.refreshToken), () => gc.revoke(g.refreshToken),
      () => gc.listEvents(g.accessToken, { calendarId: "primary", syncToken: "fake-sync.secretish" }),
      () => gc.insertEvent(g.accessToken, "primary", { id: "abcde12345", summary: "Booked",
        start: iso(START), end: iso(START + HOUR), privateProperties: {} }),
      () => gc.watch(g.accessToken, { calendarId: "primary", channelId: randomUUID(), address: "https://h.example/w", token: "t" }),
      () => gc.stopChannel(g.accessToken, { channelId: randomUUID(), resourceId: "r" })];
    const errs: GoogleRequestFailed[] = []; for (const fn of calls) for (let i = 0; i < 3; i++) errs.push(await fail(fn()));
    expect(errs).toHaveLength(18);
    for (const e of errs) {
      const text = `${e.message} ${e.code} ${String(e.stack)} ${JSON.stringify(e)}`;
      for (const s of secrets) expect(text).not.toContain(s); expect(e.code).toMatch(/^[a-z0-9_]+$/);
    }
    const base = { clientId: "id.apps.example", clientSecret: "s" };
    expect(googleClientConfigSchema.parse(base)).toEqual({ ...base, oauthBaseUrl: GOOGLE_DEFAULT_OAUTH_BASE_URL,
      tokenBaseUrl: GOOGLE_DEFAULT_TOKEN_BASE_URL, apiBaseUrl: GOOGLE_DEFAULT_API_BASE_URL });
    for (const u of ["https://g.example", "http://127.0.0.1:9999", "http://localhost:1", "http://[::1]:2"])
      expect(googleClientConfigSchema.safeParse({ ...base, apiBaseUrl: u, tokenBaseUrl: u, oauthBaseUrl: u, redirectUrl: u }).success)
        .toBe(true);
    for (const bad of [{ ...base, apiBaseUrl: "http://www.googleapis.com" }, { ...base, tokenBaseUrl: "http://10.0.0.1" },
      { ...base, oauthBaseUrl: "ftp://accounts.google.com" }, { ...base, redirectUrl: "http://api.haldenrowe.example/cb" },
      { ...base, apiBaseUrl: "https://user:pass@g.example" }, { ...base, apiBaseUrl: "not a url" },
      { ...base, clientId: "" }, { ...base, clientSecret: "" }, { clientId: "x" }, { ...base, extra: true }])
      expect(googleClientConfigSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(() => createGoogleClient({ config: { ...base, apiBaseUrl: "http://www.googleapis.com" } }))
      .toThrow(/apiBaseUrl: apiBaseUrl must use https/);
    const sec = `cs-${randomBytes(12).toString("hex")}`; let msg = "";
    try { createGoogleClient({ config: { clientId: "", clientSecret: sec } }); } catch (e) { msg = (e as Error).message; }
    expect([/clientId/.test(msg), msg.includes(sec)]).toEqual([true, false]);
  });
});
