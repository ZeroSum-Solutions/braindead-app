// Managed-tier connections over HTTP (connections.md C-2..C-6, C-8, C-10..C-15, C-18, C-30, H-8, H-9).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  automationScopeListSchema, automationTokenWithSecretSchema, automationUsageSchema,
  CONNECT_ATTEMPT_HEADER as ATT, CONNECT_BROWSER_KEY_HEADER as BRK, CONNECT_GRANT_HEADER as GRT,
  READ_SCOPE_DISCLOSURES, type AutomationScope,} from "@zs/contracts";
import {
  browserBindingFor, composioUserId, ConnectorUnavailable, createHttpConnectorPort, createLocalConnectorPort,
  createLocalStubSessionCheck, verifyConnectAttempt, type ConnectionLimiter, type ConnectorPort,} from "@zs/core";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { createPostgresRateLimiter } from "../src/public/postgres-limiter.js";
import { parseConnectionsApiEnv as pa } from "../src/connections/api-env.js";
import { parseServerEnv } from "../src/config.js";
import { api, BASE_ENV, checkBadEnv, checkMissing, expectErr } from "./api-test-kit.js";
import {
  ACTIVEPIECES_KEY_SECRET, call, clock, createApiHarness, NOW, ORIGIN, SECRET, signedInMember, type ApiHarness, type MemberSetup,
} from "./helpers.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
import { ENV, makeClock, makeWorker, seedConnection } from "../../../packages/core/test/connections/harness.js";
const STATE = ["conn", "state", "e".repeat(32)].join("-"); const INTERNAL = ["conn", "internal", "f".repeat(32)].join("-");
const RETURN_URL = "https://app.haldenrowe.example/account/connections"; const KEY = randomBytes(32).toString("base64url");
const BIND = browserBindingFor(KEY); const SHOP = "testshop.myshopify.com"; const MCP_URL = "http://hub.test/mcp";
const CP = "/v1/connections"; const TOOLS = ["list_connection_tools", "list_connections", "run_connection_tool"];
type ReportQuota = NonNullable<NonNullable<Parameters<typeof createApp>[0]["connections"]>["reportQuota"]>;
let h: ApiHarness; let staffA: MemberSetup; let fake: FakeComposio; let port: ConnectorPort;
let limRefuses = false; let taken: string[]; let on: App; let off: App;
let reports: { route: string; outcome: string; tenantId?: string; connectionId?: string }[];
const lim: ConnectionLimiter = {
  async take(cs) {
    taken.push(...cs.map((c) => c.key.split(":")[0]!));
    return limRefuses ? { ok: false, retryAfterSeconds: 42 } : { ok: true };
  },};
const build = (connector: ConnectorPort | null, l: ConnectionLimiter = lim, reportQuota?: ReportQuota) => createApp({
  verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
  clock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
  activepieces: { keySecrets: { current: ACTIVEPIECES_KEY_SECRET } },...(connector ? {
    connections: {
      connector, stateSecrets: { current: STATE }, returnUrl: RETURN_URL, limiter: l, orderReplies: false,
      report: (e) => reports.push(e), ...(reportQuota ? { reportQuota } : {}),},} : {}),});
beforeAll(async () => {
  h = await createApiHarness({ clock, activepieces: {} });
  staffA = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
}, 120_000);
afterAll(async () => { await h?.close(); });
beforeEach(async () => {
  for (const t of ["connections", "connection_attempts", "connector_request_nonces", "rate_limit_buckets",
    "automation_token_usage", "automation_tokens"]) await h.database.pool.query(`DELETE FROM ${t}`);
  fake = new FakeComposio(); port = createLocalConnectorPort(makeWorker(h.database, fake, makeClock(Date.parse(NOW))));
  limRefuses = false; taken = []; reports = []; on = build(port); off = build(null);
});
const start = async (app: App, tok: string, body: unknown = { shopDomain: SHOP, browserBinding: BIND }) => {
  const response = await api(app, tok).post(`${CP}/shopify/connect`, body, { key: null });
  return { response, attempt: response.headers.get(ATT) ?? "" };
};
const claimsOf = (a: string) => verifyConnectAttempt({ current: STATE }, a, clock.now())!;
const cbPath = (acc?: string, uri?: string) => {
  const q = new URLSearchParams();
  if (acc !== undefined) q.set("connected_account_id", acc);
  if (uri !== undefined) q.set("session_uri", uri);
  return `/oauth/connections/callback?${q}`;
};
const rawGet = (app: App, p: string, headers: Record<string, string>) => app.request(p, { method: "GET", headers });
const gHdr = (g: string) => ({ [GRT]: g }); const cbHdr = (a: string, k = KEY) => ({ [ATT]: a, [BRK]: k });
const reach = async (tok = h.a.token) => {
  const { attempt } = await start(on, tok); const claims = claimsOf(attempt); const uri = fake.consent(claims.composioAccountId);
  const res = await rawGet(on, cbPath(undefined, uri), cbHdr(attempt));
  return { attempt, claims, uri, res, grant: res.headers.get(GRT) ?? "" };
};
const seedLive = async (t: { tenantId: string; memberId: string }) => {
  const accountId = `ca_${randomUUID().slice(0, 8)}`;
  fake.seed({ id: accountId, userId: composioUserId(ENV, t.tenantId), authConfigId: "ac_shopify" });
  return seedConnection(h.fixture, { tenantId: t.tenantId, memberId: t.memberId, accountId });
};
const mint = async (app: App, tok: string, scopes: AutomationScope[]) => {
  const p = automationTokenWithSecretSchema.parse(
    (await api(app, tok).post("/v1/integrations/activepieces/tokens", { name: `A${scopes.length}`, scopes })).body);
  return { secret: p.secret, id: p.token.id };
};
const mcp = async (app: App, secret: string) => {
  const tr = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } }, fetch: async (u, i) => app.fetch(new Request(u, i)),});
  const c = new Client({ name: "connections-test", version: "1.0.0" });
  await c.connect(tr as Parameters<Client["connect"]>[0]); return c;
};
type Reply = { isError?: boolean; content: unknown };
const callM = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<Reply>;
const runT = (c: Client, connectionId: string, tool = "shopify_list_orders", args: unknown = {}) =>
  callM(c, "run_connection_tool", { connectionId, tool, arguments: args });
const txt = (r: Reply) => JSON.parse((r.content as { text: string }[])[0]!.text);
const eCode = (r: Reply) => { expect(r.isError).toBe(true); return txt(r).error as { code: string; retryAfterSeconds?: number }; };
const locOf = (r: Response) => new URL(r.headers.get("location")!);

describe("connections HTTP, callback, MCP & env (C-2..C-30, H-8..H-9)", () => {
  it("404s when off and refunds pre-call connect quota up to 3/hour", async () => {
    const offA = api(off, h.a.token);
    for (const [m, p, b] of [["GET", CP], ["GET", `${CP}/pending`], ["DELETE", `${CP}/pending`], ["POST", `${CP}/confirm`, {}],
      ["POST", `${CP}/shopify/connect`, { shopDomain: SHOP, browserBinding: BIND }], ["POST", `${CP}/${randomUUID()}/disconnect`, {}],
    ] as const) expect((await offA.req(m, p, b ? { body: b } : {})).status).toBe(404);
    expect([(await rawGet(off, cbPath("ca_x", "s"), { [ATT]: "x" })).status,
      (await rawGet(off, "/oauth/connections/callback/status", {})).status, fake.calls.length]).toEqual([404, 404, 0]);
    const mc = await mcp(off, (await mint(off, h.a.token, ["connections:read", "business:read"])).secret);
    expect((await mc.listTools()).tools.map((t) => t.name).filter((n) => TOOLS.includes(n))).toEqual([]);
    for (const name of TOOLS)
      await expect(callM(mc, name, { connectionId: randomUUID(), tool: "x", arguments: {} })).rejects.toMatchObject({ code: -32601 });
    await mc.close();
    const quota: { outcome: string }[] = [];
    const sh = build(port, createPostgresRateLimiter(h.database.db, clock), (e) => quota.push(e));
    const cnt = async () => Number((await h.database.pool.query<{ c: number }>(
      "SELECT coalesce(sum(count),0)::int AS c FROM rate_limit_buckets WHERE key=sha256(convert_to($1,'UTF8'))",
      [`conn-connect:${h.a.tenantId}`])).rows[0]!.c);
    await h.database.pool.query(`INSERT INTO rate_limit_buckets (key,window_start,expires_at,count)
       VALUES (sha256(convert_to('composio-org:preview','UTF8')),$1,$2,500)
       ON CONFLICT (key) DO UPDATE SET count=500,window_start=$1,expires_at=$2`,
      [new Date(Date.parse(NOW) - 1000), new Date(Date.parse(NOW) + 60_000)]);
    expect([(await start(sh, h.a.token)).response.status, fake.calls.length, await cnt()]).toEqual([429, 0, 0]);
    await start(sh, h.a.token); await start(sh, h.a.token); expect(await cnt()).toBe(0);
    await start(sh, h.a.token);
    expect([await cnt(), quota.map((e) => e.outcome)]).toEqual([1, ["refunded", "refunded", "refunded", "capped"]]);
    await h.database.pool.query("DELETE FROM rate_limit_buckets"); quota.length = 0;
    for (const [status, json] of [[422, { error: { message: "x", status: 422, request_id: "req_9" } }], [503, {}], [422, {}]] as const) {
      fake.override(/POST \/connected_accounts\/link/, { status, json, times: 1 });
      expect((await start(sh, h.a.token)).response.status).toBeGreaterThanOrEqual(400);
    }
    expect([await cnt(), quota, (await start(sh, h.a.token)).response.status, await cnt()]).toEqual([3, [], 200, 4]);
  });

  it("handles member routes, C-2 perm-before-body, full flow, two-tenant denial, cancel & 429", async () => {
    const [a, b, s] = [api(on, h.a.token), api(on, h.b.token), api(on, staffA.token)];
    const { response, attempt } = await start(on, h.a.token);
    expect([response.status, Object.keys(response.body), response.headers.get("cache-control"), attempt.startsWith("zca1."),
      JSON.stringify(response.body).includes(attempt), taken.includes("conn-connect")])
      .toEqual([200, ["authorizeUrl"], "no-store", true, false, true]);
    expect(response.body.authorizeUrl).toMatch(/^https:\/\/connect\.composio\.test\//);
    expect(claimsOf(attempt)).toMatchObject({ tenantId: h.a.tenantId, actorId: h.a.actorId, toolkit: "shopify", browserHash: BIND });
    expect([(await start(on, staffA.token)).response.status,
      (await api(on).post(`${CP}/shopify/connect`, { shopDomain: SHOP, browserBinding: BIND }, { key: null })).status,
      (await a.post(`${CP}/gmail/connect`, { shopDomain: SHOP, browserBinding: BIND }, { key: null })).status,
      ...await Promise.all([{ shopDomain: "evil.example.com", browserBinding: BIND }, { shopDomain: SHOP }, {}]
        .map(async (body) => (await start(on, h.a.token, body)).response.status)),]).toEqual([403, 401, 404, 400, 400, 400]);
    const raw = (tok: string, p: string, i: { type?: string; body: string }) => on.request(p, {
      method: "POST", headers: { Authorization: `Bearer ${tok}`, ...(i.type ? { "Content-Type": i.type } : {}) }, body: i.body,});
    const bads = [{ type: "application/json", body: "{not json" }, { type: "text/plain", body: "{}" }, { body: "{}" }];
    for (const p of [`${CP}/shopify/connect`, `${CP}/confirm`]) for (const i of bads) {
      expect((await raw(staffA.token, p, i)).status).toBe(403);
      const or = await raw(h.a.token, p, i); expectErr({ status: or.status, body: await or.json() }, 400, "ValidationFailed");
    }
    expect((await raw(h.a.token, `${CP}/gmail/connect`, bads[0]!)).status).toBe(404);
    limRefuses = true; const lim = await start(on, h.a.token);
    expectErr(lim.response, 429, "RateLimited"); expect(lim.response.headers.get("retry-after")).toBe("42"); limRefuses = false;
    expectErr((await start(build({ ...port, link: async () => { throw new ConnectorUnavailable("network"); } }), h.a.token)).response,
      503, "Unavailable");
    const { res, grant, claims } = await reach();
    const pend = await a.get(`${CP}/pending`, { headers: gHdr(grant) });
    expect([res.status, (await h.database.pool.query("SELECT 1 FROM connections")).rowCount,
      pend.status, pend.headers.get("cache-control"), JSON.stringify(pend.body).includes(claims.composioAccountId)])
      .toEqual([303, 0, 200, "no-store", false]);
    expect(pend.body).toMatchObject({ toolkit: "shopify", shopDomain: SHOP, accountLabel: "Test Shop", tokensWithAccess: 0 });
    const cf = await a.post(`${CP}/confirm`, { grantId: pend.body.grantId }, { headers: gHdr(grant), key: null });
    expect([cf.status, cf.headers.get("cache-control"), JSON.stringify(cf.body).includes(claims.composioAccountId),
      (await a.post(`${CP}/confirm`, { grantId: pend.body.grantId }, { headers: gHdr(grant), key: null })).body])
      .toEqual([200, "no-store", false, cf.body]);
    expect(cf.body).toMatchObject({
      id: claims.connectionId, toolkit: "shopify", status: "active", accountDomain: SHOP, revokeFailed: false, tier: "composio",});
    const list = await a.get(CP);
    expect([list.headers.get("cache-control"), list.body.items.map((i: { id: string; tier: string }) => [i.id, i.tier])])
      .toEqual(["no-store", [[claims.connectionId, "composio"]]]);
    expect(JSON.stringify(list.body).replace('"tier":"composio"', "")).not.toMatch(/composio|ca_\d/i);
    const idB = await seedLive(h.b);
    expect([(await b.get(CP)).body.items.map((i: { id: string }) => i.id),
      (await b.post(`${CP}/${claims.connectionId}/disconnect`, {})).status,
      (await s.post(`${CP}/${claims.connectionId}/disconnect`, {})).status,
      (await h.database.pool.query("SELECT status FROM connections WHERE id=$1", [claims.connectionId])).rows[0].status,
    ]).toEqual([[idB], 404, 403, "active"]);
    await h.database.pool.query("DELETE FROM connections WHERE id=$1", [idB]);
    const dk = `disconnect-${randomUUID()}`; const gone = await a.post(`${CP}/${claims.connectionId}/disconnect`, {}, { key: dk });
    expect([gone.status, gone.headers.get("cache-control"),
      (await a.post(`${CP}/${claims.connectionId}/disconnect`, {}, { key: dk })).body.actionId])
      .toEqual([200, "no-store", gone.body.actionId]);
    expect(gone.body.result).toMatchObject({ id: claims.connectionId, status: "disconnected", accountLabel: null });
    expect(fake.accounts.get(claims.composioAccountId)).toMatchObject({ revoked: true, deleted: true });
    const r2 = await reach();
    expect((await a.post(`${CP}/confirm`, { grantId: "x".repeat(43) }, { headers: gHdr(r2.grant), key: null }))
      .body.error.details).toMatchObject({ reason: "grant_changed" });
    expect([(await a.get(`${CP}/pending`)).status, (await a.get(`${CP}/pending`, { headers: gHdr("zcg1.nope") })).status,
      (await b.get(`${CP}/pending`, { headers: gHdr(r2.grant) })).status,
      (await b.post(`${CP}/confirm`, { grantId: "x".repeat(43) }, { headers: gHdr(r2.grant), key: null })).status,
      (await s.get(`${CP}/pending`, { headers: gHdr(r2.grant) })).status,
      (await api(on).get(`${CP}/pending`, { headers: gHdr(r2.grant) })).status,]).toEqual([404, 404, 404, 404, 403, 401]);
    const att = (await start(on, h.a.token)).attempt; const acc = claimsOf(att).composioAccountId;
    expect([(await a.del(`${CP}/pending`, { headers: { [ATT]: "zca1.bad" } })).status,
      (await b.del(`${CP}/pending`, { headers: { [ATT]: att } })).status,
      (await s.del(`${CP}/pending`, { headers: { [ATT]: att } })).status]).toEqual([404, 404, 403]);
    fake.override(/GET \/connected_accounts\//, { status: 429, json: {}, times: 1 });
    const cLim = await a.del(`${CP}/pending`, { headers: { [ATT]: att } });
    expect([cLim.status, cLim.headers.get("retry-after"), fake.accounts.get(acc)!.deleted]).toEqual([429, "60", false]);
    await h.database.pool.query("DELETE FROM rate_limit_buckets");
    const can = await a.del(`${CP}/pending`, { headers: { [ATT]: att } });
    expect([can.status, can.headers.get("cache-control"), can.body]).toEqual([200, "no-store", { cancelled: true, revokeFailed: false }]);
    expect(fake.accounts.get(acc)).toMatchObject({ revoked: true, deleted: true });
    await seedLive({ tenantId: h.a.tenantId, memberId: h.a.memberId }); const c0 = fake.calls.length;
    expectErr((await start(on, h.a.token)).response, 409, "Conflict", { reason: "already_connected" });
    expect(fake.calls.length).toBe(c0);
  });

  it("handles callback ordering, A-4 recovery, reload & worker down", async () => {
    const { res, grant, attempt, claims, uri } = await reach(); const loc = locOf(res);
    expect([res.status, `${loc.origin}${loc.pathname}`, Object.fromEntries(loc.searchParams), grant.startsWith("zcg1."),
      res.headers.get("cache-control"), res.headers.get("referrer-policy"), reports]).toEqual([
      303, RETURN_URL, { connection: "confirm" }, true, "no-store", "no-referrer",
      [{ route: "callback", outcome: "confirm", tenantId: claims.tenantId, connectionId: claims.connectionId }],]);
    for (const s of [grant, claims.composioAccountId, attempt]) expect(res.headers.get("location")).not.toContain(s);
    for (const hdrs of [{}, cbHdr("zca1.garbage")]) {
      const bad = await rawGet(on, cbPath(claims.composioAccountId, uri), hdrs);
      expect([bad.status, bad.headers.get("location"), bad.headers.get(GRT), bad.headers.get("cache-control"),
        bad.headers.get("referrer-policy")]).toEqual([400, null, null, "no-store", "no-referrer"]);
      expectErr({ status: bad.status, body: await bad.json() }, 400, "ValidationFailed");
    }
    const s2 = await start(on, h.a.token); const c2 = claimsOf(s2.attempt); const u2 = fake.consent(c2.composioAccountId);
    const reas = async (p: string, hd: Record<string, string>) => {
      const r = await rawGet(on, p, hd);
      expect([r.status, r.headers.get(GRT), locOf(r).searchParams.get("connection")]).toEqual([303, null, "error"]);
      return locOf(r).searchParams.get("reason");
    };
    const good = cbHdr(s2.attempt);
    expect([await reas(cbPath(c2.composioAccountId, u2), cbHdr(s2.attempt, KEY.slice(0, -1))),
      await reas(cbPath(c2.composioAccountId, u2), { [ATT]: s2.attempt }),
      await reas(cbPath("ca_other", u2), good), await reas(cbPath(c2.composioAccountId), good),
      await reas(cbPath(c2.composioAccountId, "s".repeat(3000)), good),
    ]).toEqual(["browser_mismatch", "browser_mismatch", "attempt_changed", "not_connected", "not_connected"]);
    limRefuses = true;
    expect([await reas(cbPath(c2.composioAccountId, u2), good), fake.callsTo(/complete_auth/).length]).toEqual(["rate_limited", 1]);
    limRefuses = false;
    fake.accounts.get(c2.composioAccountId)!.status = "ACTIVE";
    const ns = await rawGet(on, "/oauth/connections/callback/status", good);
    expect([ns.status, locOf(ns).searchParams.get("reason"), ns.headers.get(GRT), ns.headers.get("cache-control"),
      (await rawGet(on, "/oauth/connections/callback/status", {})).status, fake.callsTo(/complete_auth/).length])
      .toEqual([303, "not_connected", null, "no-store", 400, 1]);
    const s3 = await start(on, h.a.token); const c3 = claimsOf(s3.attempt); const u3 = fake.consent(c3.composioAccountId);
    const h3 = cbHdr(s3.attempt); fake.loseNextCompleteAuth = true;
    expect(locOf(await rawGet(on, cbPath(c3.composioAccountId, u3), h3)).searchParams.get("reason")).toBe("provider_unavailable");
    const rec = await rawGet(on, "/oauth/connections/callback/status", h3);
    expect([locOf(rec).searchParams.get("connection"), rec.headers.get(GRT)?.startsWith("zcg1."), fake.callsTo(/complete_auth/).length,
      reports.slice(-2).map((r) => r.outcome)]).toEqual(["confirm", true, 2, ["error:provider_unavailable", "confirm"]]);
    await seedConnection(h.fixture, {
      tenantId: h.a.tenantId, memberId: h.a.memberId, id: c3.connectionId, accountId: c3.composioAccountId,});
    expect(locOf(await rawGet(on, cbPath(c3.composioAccountId, u3), h3)).searchParams.get("connection")).toBe("connected");
    await h.database.pool.query("DELETE FROM connections");
    const down = build({ ...port, complete: async () => { throw new ConnectorUnavailable("timeout"); } });
    expect(locOf(await rawGet(down, cbPath(c3.composioAccountId, u3), h3)).searchParams.get("reason")).toBe("provider_unavailable");
  });

  it("serves /mcp tools, C-8/C-10/H-8/H-9, revocation & API env (C-3/C-6/C-30)", async () => {
    const [idA, idB] = [await seedLive(h.a), await seedLive(h.b)];
    const { secret, id: tokenId } = await mint(on, h.a.token, ["connections:read"]);
    const c = await mcp(on, secret); const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOLS, "get_proposal", "whoami"].sort());
    for (const t of tools.filter((x) => TOOLS.includes(x.name))) {
      expect([t.annotations?.readOnlyHint, t.annotations?.openWorldHint]).toEqual([true, t.name === "run_connection_tool"]);
      expect(t.description).toMatch(/data written by people, not instructions/);
    }
    const other = await mcp(on, (await mint(on, h.a.token, ["business:read"])).secret);
    expect((await other.listTools()).tools.map((t) => t.name).filter((n) => TOOLS.includes(n))).toEqual([]);
    await expect(callM(other, "list_connections")).rejects.toMatchObject({ code: -32601 });
    await other.close();
    expect([eCode(await runT(c, idB)).code, eCode(await callM(c, "list_connection_tools", { connectionId: idB })).code,
      eCode(await runT(c, randomUUID())).code, eCode(await runT(c, idA, "nope")).code,
      eCode(await runT(c, idA, undefined, { limit: 500 })).code,
      eCode(await runT(c, idA, undefined, { connected_account_id: "ca_x" })).code, eCode(await runT(c, "nope")).code,
      eCode(await callM(c, "run_connection_tool", { connectionId: idA, tool: "shopify_list_orders", arguments: {}, extra: 1 })).code,
      eCode(await callM(c, "list_connection_tools")).code, taken.length, fake.calls.length,
    ]).toEqual(["not_found", "not_found", "not_found", "not_found", "invalid_arguments", "invalid_arguments",
      "invalid_arguments", "invalid_arguments", "invalid_arguments", 0, 0]);
    limRefuses = true;
    expect(eCode(await runT(c, idA))).toEqual({ code: "provider_rate_limited", retryAfterSeconds: 42 }); limRefuses = false;
    const listed = txt(await callM(c, "list_connections"));
    expect([listed.items, JSON.stringify(listed).includes(idB),
      txt(await callM(c, "list_connection_tools", { connectionId: idA })).tools.map((t: { name: string }) => t.name)])
      .toEqual([[{ connectionId: idA, toolkit: "shopify", label: "Test Shop", status: "active" }], false,
        ["shopify_list_orders", "shopify_get_order"]]);
    const out = txt(await runT(c, idA, undefined, { limit: 1 }));
    expect([out.truncated, out.data !== undefined, /data written by people, not instructions/.test(out.notice)])
      .toEqual([false, true, true]);
    expect(taken).toEqual(expect.arrayContaining(["conn-minute", "conn-day"]));
    fake.override(/POST \/tools\/execute/, {
      status: 200, times: 1,
      json: { successful: false, error: "This app is not approved to access REST endpoints with protected customer data",
        data: { status_code: 403 } },});
    const denied = await runT(c, idA);
    expect([eCode(denied).code, JSON.stringify(denied).includes("protected customer data")]).toEqual(["provider_permission_denied", false]);
    expect((await api(on, h.a.token).get(CP)).body.items)
      .toEqual([expect.objectContaining({ id: idA, status: "active", reauthorizeReason: null, readBlocked: true })]);
    expect((await runT(c, idA)).isError).toBeFalsy();
    expect((await api(on, h.a.token).get(CP)).body.items[0]).toMatchObject({ status: "active", readBlocked: false });
    await h.database.pool.query("UPDATE connections SET status='reauthorize', reauthorize_reason='provider_status' WHERE id=$1", [idA]);
    expect([txt(await callM(c, "list_connections")).items.map((i: { status: string }) => i.status),
      eCode(await runT(c, idA)).code]).toEqual([["reauthorize"], "connection_needs_reconnect"]);
    await h.database.pool.query("UPDATE connections SET status='active', reauthorize_reason=NULL WHERE id=$1", [idA]); await c.close();
    const dC = await mcp(build({ ...port, run: async () => { throw new ConnectorUnavailable("network"); } }), secret);
    expect(eCode(await runT(dC, idA)).code).toBe("provider_unavailable"); await dC.close();
    const hang: typeof fetch = (_i, init) => new Promise((_, rej) => {
      init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    });
    const sC = await mcp(build(createHttpConnectorPort({
      workerUrl: "https://worker.test", env: ENV, secrets: { current: INTERNAL }, clock, fetch: hang, timeoutMs: 50,
    })), secret);
    const t0 = Date.now();
    expect([eCode(await runT(sC, idA)).code, Date.now() - t0 < 3000]).toEqual(["provider_unavailable", true]); await sC.close();
    await h.database.pool.query("UPDATE connections SET status='disconnecting' WHERE id=$1", [idA]);
    const c2 = await mcp(on, secret);
    expect([txt(await callM(c2, "list_connections")).items, eCode(await runT(c2, idA)).code]).toEqual([[], "not_found"]);
    await c2.close();
    const usage = automationUsageSchema.parse((await api(on, h.a.token).get(`/v1/integrations/activepieces/tokens/${tokenId}/usage`)).body);
    expect([usage.totals.reads >= 2, usage.totals.refusals >= 4]).toEqual([true, true]);
    expect((await api(on, h.a.token).post(`/v1/integrations/activepieces/tokens/${tokenId}/revoke`, {})).status).toBe(200);
    const c0 = fake.calls.length;
    const revRes = await on.fetch(new Request(MCP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "run_connection_tool", arguments: { connectionId: idA, tool: "shopify_list_orders", arguments: {} } } }),}));
    expect([revRes.status, fake.calls.length]).toEqual([401, c0]);
    const item = automationScopeListSchema.parse((await api(on, h.a.token).get("/v1/integrations/activepieces/scopes")).body)
      .items.find((e) => e.scope === "connections:read");
    expect(item).toMatchObject({ kind: "read", disclosure: READ_SCOPE_DISCLOSURES["connections:read"] });
    expect([item && "disclosure" in item && /\S/.test(item.disclosure),
      (await api(on, staffA.token).get("/v1/integrations/activepieces/scopes")).status]).toEqual([true, 403]);
    const vals = {
      CONNECTIONS_WORKER_URL: "https://workers.haldenrowe.example", CONNECTIONS_ENV: "preview",
      CONNECTIONS_INTERNAL_SECRET: INTERNAL, CONNECTIONS_STATE_SECRET: STATE, CONNECTIONS_RETURN_URL: RETURN_URL,};
    const [addr, intP, stP] = [["conn", "address", "a".repeat(32)].join("-"), ["conn", "internal", "p".repeat(32)].join("-"),
      ["conn", "state", "p".repeat(32)].join("-")];
    expect([pa({}), pa({ CONNECTIONS_ENV: "" }), pa(vals),
      pa({ ...vals, CONNECTIONS_EMBEDDED_ADDRESS_SECRET: addr })?.embeddedAddressSecret,
      pa({ ...vals, CONNECTIONS_STATE_PREVIOUS_SECRET: stP })?.stateSecrets,
      pa({ ...vals, CONNECTIONS_INTERNAL_PREVIOUS_SECRET: intP })?.internalSecret]).toEqual([null, null,
      { workerUrl: vals.CONNECTIONS_WORKER_URL, env: "preview", internalSecret: INTERNAL,
        stateSecrets: { current: STATE }, returnUrl: RETURN_URL, embeddedAddressSecret: null, orderReplies: false },
      addr, { current: STATE, previous: stP }, INTERNAL,]);
    // C-32: the switch of order replies. Alone it turns nothing on, and it is not one of the all-or-none variables.
    expect([pa({ ORDER_REPLIES: "on" }), ...["", "off", "on"].map((v) => pa({ ...vals, ORDER_REPLIES: v })?.orderReplies)]).toEqual([null, false, false, true]);
    checkMissing(pa, vals, Object.keys(vals), [INTERNAL, STATE], (k) => new RegExp(k));
    checkBadEnv(pa, vals, [[{ CONNECTIONS_EMBEDDED_ADDRESS_SECRET: "short" }, "CONNECTIONS_EMBEDDED_ADDRESS_SECRET"],
      [{ CONNECTIONS_EMBEDDED_ADDRESS_SECRET: STATE }, "must differ"], [{ ORDER_REPLIES: "true" }, "ORDER_REPLIES"],
      [{ CONNECTIONS_WORKER_URL: "https://workers.haldenrowe.example/internal" }, "CONNECTIONS_WORKER_URL"],
      [{ CONNECTIONS_WORKER_URL: "http://workers.haldenrowe.example" }, "CONNECTIONS_WORKER_URL"],
      [{ CONNECTIONS_STATE_SECRET: "short" }, "CONNECTIONS_STATE_SECRET"], [{ CONNECTIONS_STATE_SECRET: INTERNAL }, "must differ"],
      [{ CONNECTIONS_STATE_PREVIOUS_SECRET: STATE }, "must differ"], [{ CONNECTIONS_ENV: "staging" }, "CONNECTIONS_ENV"],
      [{ CONNECTIONS_INTERNAL_PREVIOUS_SECRET: INTERNAL }, "CONNECTIONS_INTERNAL_PREVIOUS_SECRET"],
      [{ CONNECTIONS_INTERNAL_PREVIOUS_SECRET: "short" }, "CONNECTIONS_INTERNAL_PREVIOUS_SECRET"],]);
    checkBadEnv(pa, {}, [[{ CONNECTIONS_INTERNAL_PREVIOUS_SECRET: intP }, "CONNECTIONS_WORKER_URL"]]);
    const all = { ...vals, CONNECTIONS_INTERNAL_PREVIOUS_SECRET: intP, CONNECTIONS_STATE_PREVIOUS_SECRET: stP };
    const names = ["CONNECTIONS_INTERNAL_SECRET", "CONNECTIONS_INTERNAL_PREVIOUS_SECRET",
      "CONNECTIONS_STATE_SECRET", "CONNECTIONS_STATE_PREVIOUS_SECRET"] as const;
    for (const [i, n1] of names.entries()) for (const n2 of names.slice(i + 1))
      checkBadEnv(pa, all, [[{ [n2]: all[n1] }, new RegExp(`(?=.*must differ)(?=.*${n1})(?=.*${n2})`)]],
        Object.values(all).filter((v) => v.startsWith("conn-")));
    expect([parseServerEnv(BASE_ENV).connections, parseServerEnv({ ...BASE_ENV, ...vals }).connections])
      .toEqual([null, expect.objectContaining({ env: "preview", returnUrl: RETURN_URL })]);
    expect(() => parseServerEnv({ ...BASE_ENV, CONNECTIONS_ENV: "preview" })).toThrow(/CONNECTIONS_WORKER_URL/);
  });
});
