// M5 Google Calendar connections (google-calendar.md G-1..G-3, G-5) against in-process fake Google.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  calendarConnectionListSchema, calendarConnectionSchema, CONNECT_BROWSER_KEY_HEADER,
  connectGoogleCalendarResponseSchema, PENDING_GRANT_HEADER, PENDING_GRANT_PATTERN,} from "@zs/contracts";
import {
  browserBindingFor, DatabaseUnavailable, derivedId, openRefreshToken, pkceChallenge, pkceVerifier, signConnectState, verifyConnectState,
} from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import { addResource, api, expectErr } from "./api-test-kit.js";
import {
  calendarApp, createFakeGoogle, fakeClient, googleConfig, PREVIOUS_STATE_SECRET,
  REDIRECT_URL, RETURN_URL, STATE_SECRET, TOKEN_PRIVATE_KEY, type FakeGoogle,} from "./calendar-fixtures.js";
import { call, createApiHarness, NOW, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
let now = Date.parse(NOW); const clock = { now: () => new Date(now) };
let h: ApiHarness; let google: FakeGoogle; let app: ReturnType<typeof calendarApp>;
let onError: ReturnType<typeof vi.fn<(error: unknown) => void>>;
beforeAll(async () => { h = await createApiHarness({ clock }); google = await createFakeGoogle({ clock }); });
afterAll(async () => { await google?.close(); await h?.close(); });
beforeEach(() => {
  now = Date.parse(NOW); onError = vi.fn<(error: unknown) => void>();
  app = calendarApp(h, { clock, googleCalendar: googleConfig(fakeClient(google)), onError });
});
const P = "/v1/calendar";
const nr = (tId = h.a.tenantId) => addResource(h, tId, { schedule: "empty" });
const newBK = () => randomBytes(32).toString("base64url");
const BK = newBK(); const BIND = browserBindingFor(BK);
const reg = (ch: string, over: { email?: string; refreshToken?: boolean; scope?: string } = {}) =>
  google.registerCode({ codeChallenge: ch, redirectUri: REDIRECT_URL, ...over });
const start = (tok: string, resourceId: unknown, key: string | null = randomUUID(), t = app) =>
  api(t, tok).post(`${P}/google/connect`, { resourceId, browserBinding: BIND }, { key });
const flowFor = async (m: Pick<MemberSetup, "token" | "tenantId"> = h.a, rId?: string, key = randomUUID()) => {
  const res = await start(m.token, rId ?? await nr(m.tenantId), key);
  expect(res.status).toBe(200);
  const { authorizeUrl } = connectGoogleCalendarResponseSchema.parse(res.body);
  const q = new URL(authorizeUrl).searchParams;
  return { authorizeUrl, q, state: q.get("state")!, ch: q.get("code_challenge")!, cId: derivedId(m.tenantId, key, "calendar_connection") };
};
const consent = async (url: string) => {
  const res = await fetch(url, { redirect: "manual" });
  const loc = new URL(res.headers.get("location")!);
  expect([res.status, `${loc.origin}${loc.pathname}`]).toEqual([302, REDIRECT_URL]);
  return loc.searchParams;
};
const cb = async (query: Record<string, string>, t = app, bk: string | null = BK) => {
  const res = await t.request(`/oauth/google/callback?${new URLSearchParams(query)}`, {
    headers: bk === null ? {} : { [CONNECT_BROWSER_KEY_HEADER]: bk },});
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) as unknown : null };
};
const land = (res: Awaited<ReturnType<typeof cb>>) => {
  expect([res.status, res.headers.get("cache-control"), res.headers.get("referrer-policy")]).toEqual([303, "no-store", "no-referrer"]);
  const loc = new URL(res.headers.get("location")!); const exp = new URL(RETURN_URL);
  expect([`${loc.origin}${loc.pathname}`, loc.searchParams.get("tab"), loc.searchParams.has("code"), loc.searchParams.has("state")])
    .toEqual([`${exp.origin}${exp.pathname}`, "google", false, false]);
  return Object.fromEntries([...loc.searchParams].filter(([n]) => n !== "tab"));
};
const staged = (res: Awaited<ReturnType<typeof cb>>) => {
  expect(land(res)).toEqual({ calendar: "confirm" });
  const g = res.headers.get(PENDING_GRANT_HEADER)!;
  expect([PENDING_GRANT_PATTERN.test(g), res.headers.get("location")!.includes(g.slice(5, 40))]).toEqual([true, false]);
  return g;
};
const gHdr = (g: string | null) => (g === null ? {} : { [PENDING_GRANT_HEADER]: g });
const gId = (g: string | null) => (g === null ? "x".repeat(43) : createHash("sha256").update(g).digest("base64url"));
const pend = (tok: string | undefined, g: string | null, t = app) => api(t, tok).get(`${P}/google/pending`, { headers: gHdr(g) });
const conf = (tok: string | undefined, g: string | null, t = app, body: unknown = { grantId: gId(g) }) =>
  api(t, tok).post(`${P}/google/confirm`, body, { headers: gHdr(g), key: null });
const through = async (q: Record<string, string>, m: Pick<MemberSetup, "token"> = h.a, t = app) => conf(m.token, staged(await cb(q, t)), t);
type Row = { id: string; status: string; resource_id: string; created_by: string; refresh_token_sealed: string | null;
  account_email: string | null; scope: string };
const rows = (tId = h.a.tenantId) => h.fixture.service(async (tx) => (await tx.query<Row>(
  `SELECT id,status::text AS status,resource_id,created_by,refresh_token_sealed,account_email,scope
     FROM calendar_connections WHERE tenant_id=$1 ORDER BY created_at,id`, [tId])).rows);
const row = async (id: string, tId = h.a.tenantId) => (await rows(tId)).find((r) => r.id === id);
const tc = () => google.requestsTo("token").length;
const rev = () => google.requestsTo("revoke").map((r) => r.form.token);
const gOf = (email: string) => google.grants().find((g) => g.email === email)!;
const ue = (l: string) => `${l}-${randomUUID().slice(0, 8)}@calendar.test`;
const hold = () => {
  let release!: () => void; let reached!: () => void;
  const arrived = new Promise<void>((r) => { reached = r; });
  google.failNext("token", { hold: new Promise<void>((r) => { release = r; }), reached });
  return { arrived, release: () => release() };
};
const setSt = (id: string, status: string) => h.fixture.service((tx) => tx.query(
  `UPDATE calendar_connections SET status=$3::calendar_connection_status,
     refresh_token_sealed=CASE WHEN $3='disconnected' THEN NULL ELSE refresh_token_sealed END WHERE tenant_id=$1 AND id=$2`,
  [h.a.tenantId, id, status]));

describe("Google Calendar OAuth & connections (G-1..G-3, G-5)", () => {
  it("handles connect PKCE/auth/off, confirm sealed token/redaction/replay/list", async () => {
    const rId = await nr(); const key = randomUUID(); const before = await rows();
    const res = await start(h.a.token, rId, key);
    const url = new URL(connectGoogleCalendarResponseSchema.parse(res.body).authorizeUrl);
    const q = url.searchParams; const cId = derivedId(h.a.tenantId, key, "calendar_connection");
    expect([res.status, res.headers.get("cache-control"), `${url.origin}${url.pathname}`])
      .toEqual([200, "no-store", `${google.baseUrl}/o/oauth2/v2/auth`]);
    expect(Object.fromEntries([...q].filter(([n]) => !["state", "code_challenge"].includes(n)))).toEqual({
      client_id: google.clientId, redirect_uri: REDIRECT_URL, response_type: "code",
      scope: "openid email https://www.googleapis.com/auth/calendar.events",
      access_type: "offline", prompt: "consent", include_granted_scopes: "true", code_challenge_method: "S256",});
    expect(verifyConnectState({ current: STATE_SECRET }, q.get("state")!, clock.now())).toEqual({
      tenantId: h.a.tenantId, actorId: h.a.actorId, resourceId: rId, connectionId: cId, browserBinding: BIND, expiresAt: now + 600_000,});
    expect([verifyConnectState({ current: PREVIOUS_STATE_SECRET }, q.get("state")!, clock.now()), q.get("code_challenge"), await rows(),
      new URL(connectGoogleCalendarResponseSchema.parse((await start(h.a.token, rId, key)).body).authorizeUrl)
        .searchParams.get("code_challenge")])
      .toEqual([null, pkceChallenge(pkceVerifier(STATE_SECRET, cId)), before, q.get("code_challenge")]);
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expectErr(await start(staff.token, rId), 403, "Forbidden");
    expect([(await call(app, "POST", `${P}/google/connect`, { body: { resourceId: rId }, key: randomUUID() })).status,
      (await start(h.a.token, h.b.resourceId)).status, (await start(h.a.token, rId, null)).status,
      (await start(h.a.token, rId, `oauth-google:${randomUUID()}`)).status, (await start(h.a.token, "not-a-uuid")).status,
      (await api(app, h.a.token).post(`${P}/google/connect`, { resourceId: rId, browserBinding: BIND, extra: 1 })).status,
    ]).toEqual([401, 403, 400, 400, 400, 400]);
    for (const bb of [undefined, "", BIND.slice(1), `${BIND}A`, `${BIND.slice(0, 42)}=`, BK.replace(/./, "+")])
      expect((await api(app, h.a.token).post(`${P}/google/connect`, { resourceId: rId, browserBinding: bb })).status).toBe(400);
    const off = calendarApp(h, { clock });
    expectErr(await start(h.a.token, h.a.resourceId, randomUUID(), off), 404, "NotFound");
    expect([(await cb({ state: "x", code: "y" }, off)).status, (await cb({ state: "x", code: "y" }, h.app)).status]).toEqual([404, 404]);
    const f = await flowFor(); google.setConsent({ email: "studio@calendar.test" });
    const back = await consent(f.authorizeUrl);
    const grant = staged(await cb({ state: back.get("state")!, code: back.get("code")!, scope: "ignored" }));
    expect(await row(f.cId)).toBeUndefined();
    const shown = await pend(h.a.token, grant);
    expect([shown.status, shown.headers.get("cache-control"), JSON.stringify(shown.body).includes("zsg1.")])
      .toEqual([200, "no-store", false]);
    expect(shown.body).toMatchObject({ grantId: gId(grant), accountEmail: "studio@calendar.test" });
    const ok = await conf(h.a.token, grant);
    expect(calendarConnectionSchema.parse(ok.body)).toMatchObject({ id: f.cId, status: "active" });
    const st = (await row(f.cId))!;
    expect(st).toMatchObject({ status: "active", created_by: h.a.actorId, account_email: "studio@calendar.test" });
    expect(st.scope.split(" ")).toContain("https://www.googleapis.com/auth/calendar.events");
    const g = gOf("studio@calendar.test"); const ctx = { tenantId: h.a.tenantId, connectionId: f.cId };
    expect([openRefreshToken(TOKEN_PRIVATE_KEY, ctx, st.refresh_token_sealed!),
      openRefreshToken(TOKEN_PRIVATE_KEY, { ...ctx, connectionId: randomUUID() }, st.refresh_token_sealed!),
      openRefreshToken(TOKEN_PRIVATE_KEY, { ...ctx, tenantId: h.b.tenantId }, st.refresh_token_sealed!),
    ]).toEqual([g.refreshToken, null, null]);
    const rawS = Buffer.from(grant.split(".")[1]!, "base64url").toString("utf8");
    for (const s of [g.refreshToken, ...g.accessTokens]) expect(rawS).not.toContain(s);
    expect(google.requestsTo("token").at(-1)!.form).toMatchObject({
      grant_type: "authorization_code", code: back.get("code"), redirect_uri: REDIRECT_URL,
      code_verifier: pkceVerifier(STATE_SECRET, f.cId),});
    const act = await h.fixture.service(async (tx) => (await tx.query<{ actor_id: string; idempotency_key: string; result: unknown }>(
      "SELECT actor_id,idempotency_key,result,payload FROM actions"
      + " WHERE tenant_id=$1 AND action_type='calendar.google.connect' AND target->>'id'=$2", [h.a.tenantId, f.cId])).rows);
    expect([act.length, act[0]?.actor_id, act[0]?.idempotency_key, JSON.stringify(act[0]!.result).includes("zsg1.")])
      .toEqual([1, h.a.actorId, `oauth-google:${f.cId}`, false]);
    for (const at of g.accessTokens) expect(JSON.stringify(act[0])).not.toContain(at);
    const tc0 = tc();
    expect(rev()).not.toContain(g.refreshToken);
    expect(await conf(h.a.token, grant)).toMatchObject({ status: 200, body: ok.body });
    expect(land(await cb({ state: back.get("state")!, code: back.get("code")! }))).toEqual({ calendar: "connected" });
    expect([tc(), (await rows()).filter((r) => r.id === f.cId).length]).toEqual([tc0, 1]);
    const list = await api(app, h.a.token).get(`${P}/connections`);
    expect(calendarConnectionListSchema.parse(list.body).items.find((i) => i.id === f.cId)).toEqual({
      id: f.cId, provider: "google", resourceId: st.resource_id, calendarId: "primary",
      accountEmail: "studio@calendar.test", status: "active", lastSyncedAt: null, lastError: null, createdAt: NOW,});
    expect([JSON.stringify(list.body).includes("zsg1."), onError.mock.calls.length]).toEqual([false, 0]);
  });

  it("handles bad/expired state, browser_mismatch, rotation, denied, exchange & scope failures", async () => {
    const f1 = await flowFor();
    const forged = signConnectState(["forged", "x".repeat(40)].join("-"),
      verifyConnectState({ current: STATE_SECRET }, f1.state, clock.now())!);
    const [b1, t1] = f1.state.slice("zgs1.".length).split(".");
    const tampered = `zgs1.${b1!.slice(0, -2)}${b1!.at(-2) === "A" ? "B" : "A"}${b1!.at(-1)}.${t1}`;
    const tc0 = tc();
    for (const q of [{ code: "c" }, { state: "", code: "c" }, { state: forged, code: "c" },
      { state: tampered, code: "c" }, { state: "garbage", error: "access_denied" }]) {
      const r = await cb(q);
      expect([r.status, r.headers.get("location"), r.headers.get("cache-control"), r.headers.get("referrer-policy"), r.body])
        .toEqual([400, null, "no-store", "no-referrer",
          { error: { code: "ValidationFailed", message: "Invalid OAuth state", details: {} } }]);
    }
    now += 600_000; expect([(await cb({ state: f1.state, code: "c" })).status, tc()]).toEqual([400, tc0]); now = Date.parse(NOW);
    const f2 = await flowFor(); const b2 = await consent(f2.authorizeUrl); const q2 = { state: b2.get("state")!, code: b2.get("code")! };
    for (const bk of [newBK(), null, "", BIND, BK.slice(1), `${BK}A`, `${BK.slice(0, 42)}é`]) {
      expect([land(await cb(q2, app, bk)), land(await cb({ state: q2.state, error: "access_denied" }, app, bk))])
        .toEqual([{ calendar: "error", reason: "browser_mismatch" }, { calendar: "error", reason: "browser_mismatch" }]);
    }
    expect(await row(f2.cId)).toBeUndefined(); staged(await cb(q2));
    expect(land(await cb(q2, app, newBK()))).toEqual({ calendar: "error", reason: "browser_mismatch" });
    const rotK = randomUUID(); const rotR = await nr();
    const prevApp = calendarApp(h, {
      clock, googleCalendar: googleConfig(fakeClient(google), { stateSecrets: { current: PREVIOUS_STATE_SECRET } }),});
    const rotUrl = connectGoogleCalendarResponseSchema.parse((await start(h.a.token, rotR, rotK, prevApp)).body).authorizeUrl;
    const rb = await consent(rotUrl);
    const rotApp = calendarApp(h, {
      clock, googleCalendar: googleConfig(fakeClient(google), { stateSecrets: { current: STATE_SECRET, previous: PREVIOUS_STATE_SECRET } }),
    });
    expect((await through({ state: rb.get("state")!, code: rb.get("code")! }, h.a, rotApp)).status).toBe(200);
    expect(google.requestsTo("token").at(-1)!.form.code_verifier)
      .toBe(pkceVerifier(PREVIOUS_STATE_SECRET, derivedId(h.a.tenantId, rotK, "calendar_connection")));
    const rev0 = rev().length;
    const df = await flowFor(); google.setConsent({ deny: true }); const db = await consent(df.authorizeUrl); google.setConsent({});
    expect(land(await cb({ state: db.get("state")!, error: db.get("error")! }))).toEqual({ calendar: "error", reason: "denied" });
    const ef = await flowFor(); const reas = async (q: Record<string, string>) => land(await cb({ state: ef.state, ...q }));
    const other = reg(pkceChallenge(pkceVerifier(STATE_SECRET, randomUUID()))); const good = reg(ef.ch);
    expect([await reas({ code: "4/never-issued" }), await reas({ code: other })])
      .toEqual([{ calendar: "error", reason: "exchange_failed" }, { calendar: "error", reason: "exchange_failed" }]);
    google.failNext("token", { status: 503 }); expect(await reas({ code: good })).toEqual({ calendar: "error", reason: "exchange_failed" });
    google.failNext("token", "drop");
    expect([await reas({ code: good }), await reas({}), await reas({ code: good })])
      .toEqual([{ calendar: "error", reason: "exchange_failed" },
        { calendar: "error", reason: "exchange_failed" }, { calendar: "confirm" }]);
    const sf = await flowFor(); const [e1, e2, e3] = [ue("no-refresh"), ue("narrow"), ue("readonly")];
    expect([land(await cb({ state: sf.state, code: reg(sf.ch, { email: e1, refreshToken: false }) })),
      land(await cb({ state: sf.state, code: reg(sf.ch, { email: e2, scope: "openid https://www.googleapis.com/auth/userinfo.email" }) })),
      land(await cb({
        state: sf.state, code: reg(sf.ch, { email: e3, scope: "openid https://www.googleapis.com/auth/calendar.events.readonly" }),
      })),]).toEqual([{ calendar: "error", reason: "no_refresh_token" }, { calendar: "error", reason: "scope_missing" },
      { calendar: "error", reason: "scope_missing" },]);
    expect([await row(sf.cId), rev().length, onError.mock.calls.length, gOf(e1).revoked, gOf(e2).revoked, gOf(e3).revoked])
      .toEqual([undefined, rev0, 0, false, false, false]);
  });

  it("handles demotion/removal, tab race, reload states, key binding, reconnect, DB 503, relayed grant & disconnect", async () => {
    const rev0 = rev().length;
    const dem = await signedInMember(h.database, h.fixture, h.a.tenantId, "owner");
    const df = await flowFor(dem); const dEmail = ue("demoted"); const ex = hold();
    const pDem = cb({ state: df.state, code: reg(df.ch, { email: dEmail }) }); await ex.arrived;
    await h.fixture.service((tx) => tx.query("UPDATE tenant_members SET role='staff' WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, dem.memberId]));
    ex.release(); const sgD = staged(await pDem);
    expect([(await pend(dem.token, sgD)).status, (await conf(dem.token, sgD)).status, gOf(dEmail).revoked, await row(df.cId)])
      .toEqual([403, 403, false, undefined]);
    for (const status of ["active", "disconnecting"] as const) {
      const f = await flowFor(); const [slow, fast] = [ue("slow-tab"), ue("fast-tab")]; const hld = hold();
      const sp = cb({ state: f.state, code: reg(f.ch, { email: slow }) }); await hld.arrived;
      expect((await through({ state: f.state, code: reg(f.ch, { email: fast }) })).status).toBe(200);
      if (status !== "active") await setSt(f.cId, status);
      hld.release(); const ans = await conf(h.a.token, staged(await sp));
      if (status === "active") expect([ans.status, (ans.body as { accountEmail: string }).accountEmail]).toEqual([200, fast]);
      else expectErr(ans, 409, "Conflict", { reason: "conflict" });
      expect([gOf(slow).revoked, gOf(fast).revoked, openRefreshToken(TOKEN_PRIVATE_KEY,
        { tenantId: h.a.tenantId, connectionId: f.cId }, (await row(f.cId))!.refresh_token_sealed!)])
        .toEqual([false, false, gOf(fast).refreshToken]);
    }
    expect(rev()).toHaveLength(rev0);
    const rl = await flowFor(); const rb = await consent(rl.authorizeUrl);
    const reload = async () => land(await cb({ state: rb.get("state")!, code: rb.get("code")! }));
    expect((await through({ state: rb.get("state")!, code: rb.get("code")! })).status).toBe(200);
    const tc1 = tc();
    for (const [st, exp] of [["active", { calendar: "connected" }], ["reauthorize", { calendar: "error", reason: "conflict" }],
      ["disconnecting", { calendar: "error", reason: "conflict" }], ["active", { calendar: "connected" }],
      ["disconnected", { calendar: "error", reason: "conflict" }]] as const) {
      await setSt(rl.cId, st); expect(await reload()).toEqual(exp);
    }
    expect(tc()).toBe(tc1);
    const k = randomUUID(); const [r1, r2] = [await nr(), await nr()];
    const [kf1, kf2] = [await flowFor(h.a, r1, k), await flowFor(h.a, r2, k)];
    const kb1 = await consent(kf1.authorizeUrl);
    expect((await through({ state: kb1.get("state")!, code: kb1.get("code")! })).status).toBe(200);
    expectErr(await start(h.a.token, r2, k), 409, "Conflict", { reason: "idempotency_key_reused" });
    const kb2 = await consent(kf2.authorizeUrl);
    expect([land(await cb({ state: kb2.get("state")!, code: kb2.get("code")! })), (await row(kf1.cId))!.resource_id,
      (await start(h.a.token, r1, k)).status]).toEqual([{ calendar: "error", reason: "conflict" }, r1, 200]);
    await setSt(kf1.cId, "disconnecting"); expect((await start(h.a.token, r1, k)).status).toBe(409);
    const pre = await signedInMember(h.database, h.fixture, h.a.tenantId, "owner");
    const pf = await flowFor(pre); const pb = await consent(pf.authorizeUrl);
    await h.fixture.service((tx) => tx.query("UPDATE tenant_members SET role='staff' WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, pre.memberId]));
    expect(land(await cb({ state: pb.get("state")!, code: pb.get("code")! }))).toEqual({ calendar: "error", reason: "forbidden" });
    const gone = await signedInMember(h.database, h.fixture, h.a.tenantId, "owner"); const gf = await flowFor(gone);
    await h.fixture.service((tx) => tx.query("DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2", [h.a.tenantId, gone.memberId]));
    expect(land(await cb({ state: gf.state, code: "4/any" }))).toEqual({ calendar: "error", reason: "forbidden" });
    const rcR = await nr();
    const conn = async (m: Pick<MemberSetup, "token" | "tenantId"> = h.a, rId?: string) => {
      const f = await flowFor(m, rId); const b = await consent(f.authorizeUrl);
      expect((await through({ state: b.get("state")!, code: b.get("code")! }, m)).status).toBe(200);
      return f.cId;
    };
    const [first, second] = [await conn(h.a, rcR), await conn(h.a, rcR)];
    expect([(await row(first))!.status, (await row(second))!.status, (await row(first))!.refresh_token_sealed !== null])
      .toEqual(["disconnecting", "active", true]);
    const downRes = await cb({ state: (await flowFor()).state, code: "4/any" }, calendarApp(h, {
      clock, googleCalendar: googleConfig(fakeClient(google)), db: { tenant: () => Promise.reject(new DatabaseUnavailable("connect")),
        withoutTenant: () => Promise.reject(new DatabaseUnavailable("connect")) } satisfies ScopedDatabase,}));
    expectErr(downRes, 503, "Unavailable");
    expect([downRes.headers.get("cache-control"), downRes.headers.get("referrer-policy")]).toEqual(["no-store", "no-referrer"]);
    const fi = await flowFor(); const intr = ue("intruder");
    const sg = staged(await cb({ state: fi.state, code: reg(fi.ch, { email: intr }) }));
    expect((await pend(h.a.token, sg)).body).toMatchObject({ accountEmail: intr });
    const otherOwner = await signedInMember(h.database, h.fixture, h.a.tenantId, "owner");
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    for (const [t, st] of [[otherOwner.token, 404], [h.b.token, 404], [staff.token, 403], [undefined, 401]] as const)
      expect([(await pend(t, sg)).status, (await conf(t, sg)).status]).toEqual([st, st]);
    now += 600_000;
    expect([(await pend(h.a.token, sg)).status, (await conf(h.a.token, sg)).status, gOf(intr).revoked]).toEqual([404, 404, false]);
    now = Date.parse(NOW);
    const f1 = await flowFor(); const g1 = staged(await cb({ state: f1.state, code: (await consent(f1.authorizeUrl)).get("code")! }));
    const shownId = ((await pend(h.a.token, g1)).body as { grantId: string }).grantId;
    const f2 = await flowFor(); const other = ue("other-tab");
    const g2 = staged(await cb({ state: f2.state, code: reg(f2.ch, { email: other }) }));
    expectErr(await conf(h.a.token, g2, app, { grantId: shownId }), 409, "Conflict", { reason: "grant_changed" });
    for (const body of [null, {}, { grantId: "short" }, { grantId: shownId, extra: 1 }, undefined])
      expect((await api(app, h.a.token).post(`${P}/google/confirm`, body, { headers: gHdr(g2), key: null })).status).toBe(400);
    const rr = (await pend(h.a.token, g2)).body as { grantId: string };
    expect([rr, (await conf(h.a.token, g2, app, { grantId: rr.grantId })).body, await row(f1.cId)])
      .toEqual([expect.objectContaining({ grantId: gId(g2), accountEmail: other }),
        expect.objectContaining({ id: f2.cId, accountEmail: other }), undefined]);
    const [, body, tag] = g1.split(".");
    for (const bad of [null, "", "zgg1.x.y", `zgg1.${body}.${tag!.slice(0, -1)}${tag!.endsWith("A") ? "B" : "A"}`, f1.state, `${g1}x`]) {
      expectErr(await pend(h.a.token, bad), 404, "NotFound"); expect((await conf(h.a.token, bad)).status).toBe(404);
    }
    const off = calendarApp(h, { clock });
    expect([(await pend(h.a.token, g1, off)).status, (await conf(h.a.token, g1, off)).status]).toEqual([404, 404]);
    const disc = (tok: string, id: string, key: string | null = randomUUID()) =>
      api(app, tok).post(`${P}/connections/${id}/disconnect`, undefined, { key });
    const [mine, theirs] = [await conn(h.a), await conn(h.b)];
    const lA = calendarConnectionListSchema.parse((await api(app, h.a.token).get(`${P}/connections`)).body).items.map((i) => i.id);
    const lB = calendarConnectionListSchema.parse((await api(app, h.b.token).get(`${P}/connections`)).body).items.map((i) => i.id);
    expect([lA.includes(mine), lA.includes(theirs), lB.includes(theirs), lB.includes(mine),
      calendarConnectionListSchema.parse((await api(app, staff.token).get(`${P}/connections`)).body).items.map((i) => i.id).sort(),
      (await call(app, "GET", `${P}/connections`)).status]).toEqual([true, false, true, false, lA.sort(), 401]);
    const dk = randomUUID(); const d1 = await disc(h.a.token, mine, dk);
    expect(calendarConnectionSchema.parse((d1.body as { result: unknown }).result)).toMatchObject({ id: mine, status: "disconnecting" });
    expect([await disc(h.a.token, mine, dk), (await disc(h.a.token, mine)).body])
      .toEqual([expect.objectContaining({ status: 200, body: d1.body }),
        expect.objectContaining({ result: expect.objectContaining({ status: "disconnecting" }) })]);
    await setSt(mine, "disconnected"); expect((await disc(h.a.token, mine)).body).toMatchObject({ result: { status: "disconnected" } });
    const ra = await conn(h.a); await setSt(ra, "reauthorize");
    expect((await disc(h.a.token, ra)).body).toMatchObject({ result: { status: "disconnecting" } });
    const live = await conn(h.a);
    expect([(await disc(staff.token, live)).status, (await disc(h.a.token, live, null)).status,
      (await disc(h.a.token, "not-a-uuid")).status, (await disc(h.a.token, randomUUID())).status]).toEqual([403, 400, 400, 404]);
    expectErr(await disc(h.b.token, live), 404, "NotFound"); expect((await row(live))!.status).toBe("active");
  });
});
