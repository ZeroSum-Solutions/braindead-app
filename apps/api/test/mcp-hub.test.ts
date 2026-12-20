// hub-access.md H-3..H-11 over HTTP: MCP SDK client against the real app as zs_runtime on Postgres.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  apiErrorBodySchema, AUTOMATION_SCOPES, automationScopeListSchema, agentBusinessProfileSchema,
  proposalRecordSchema, READ_SCOPE_DISCLOSURES, READ_SCOPES, type AutomationScope,
} from "@zs/contracts";
import { DatabaseUnavailable, type ScopedDatabase } from "@zs/db";
import {
  answeredAtDeadline, appOnDatabase, call, contactAndDeal, createApiHarness, NOW,
  provisionPage, signedInMember, type ApiHarness, type MemberSetup, type TenantSetup, waitUntil,
} from "./helpers.js";
import {
  DATABASE_TEST_MS, flipSecret, interceptDb, MCP_URL, mcpHeaders, mcpPost as rpc, mintAutomationToken,
  patientApp, patientDb, qCount, revokeToken, rpcMsg as msg, rpcTool as tool, TOKENS_PATH, usageOfToken,
} from "./mcp-shared.js";
const ALL_SCOPES: AutomationScope[] = [
  "contacts:propose", "deals:propose", "bookings:propose", "contacts:read", "deals:read",
  "bookings:read", "inbox:read", "results:read", "business:read", "connections:read",
];
const PROPOSE_TOOLS = ["propose_booking_create", "propose_contact_upsert", "propose_deal_create", "propose_deal_move_stage"];
const READ_TOOLS = [
  "get_business", "get_contact", "get_thread", "home_results", "list_bookings",
  "list_contacts", "list_deals", "list_pipelines", "list_resources", "list_threads",
];
let h: ApiHarness, clockMs = Date.parse(NOW);
const clock = { now: () => new Date(clockMs) }, minted: { owner: MemberSetup; id: string }[] = [];
const init = () => msg("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } });
const em = (p: string) => `${p}-${randomUUID().slice(0, 6)}@haldenrowe.example`;
const pApp = (db: ScopedDatabase = patientDb(h), extra: Record<string, unknown> = {}) => patientApp(db, clock, extra);
const appOf = (db: ScopedDatabase = h.database.db, extra: Record<string, unknown> = {}) => appOnDatabase(db, { clock, ...extra });
const st = async (app: ApiHarness["app"], s: string | null, b: unknown, e?: Record<string, string>) => (await rpc(app, s, b, e)).status;
const errCode = async (app: ApiHarness["app"], s: string | null, b: unknown, e?: Record<string, string>) =>
  (await (await rpc(app, s, b, e)).json()).error.code;
const q = (sql: string, p?: unknown[]) => qCount(h, sql, p);
const rev = (id: string, app = h.app) => revokeToken(h, h.a, id, app);
beforeAll(async () => { h = await createApiHarness({ clock, activepieces: {} }); }, DATABASE_TEST_MS);
afterAll(async () => { await h?.close(); });
afterEach(async () => { clockMs = Date.parse(NOW); for (const { owner, id } of minted.splice(0)) await revokeToken(h, owner, id); });
const mint = async (owner: MemberSetup, scopes: AutomationScope[], extra: { expiresInDays?: number | null } = {}) => {
  const c = await mintAutomationToken(h, owner, scopes, extra); minted.push({ owner, id: c.token.id }); return c;
};
async function connect(secret: string, app: ApiHarness["app"] = h.app) {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } }, fetch: async (u, i) => app.fetch(new Request(u, i)),
  });
  const client = new Client({ name: "hub-test", version: "1.0.0" });
  await client.connect(transport as Parameters<Client["connect"]>[0]); return { client, transport };
}
type ToolReply = { isError?: boolean; content: unknown; structuredContent?: unknown };
const text = (r: ToolReply) => JSON.parse((r.content as { text: string }[])[0]!.text);
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
const cm = (c: Client, n: string, a: Record<string, unknown> = {}) => c.callTool({ name: n, arguments: a }) as Promise<ToolReply>;
const jm = async (c: Client, n: string, a?: Record<string, unknown>) => text(await cm(c, n, a));
const failCode = (r: ToolReply) => { expect(r.isError).toBe(true); return apiErrorBodySchema.parse(text(r)).error.code; };
const fc = async (c: Client, n: string, a?: Record<string, unknown>) => failCode(await cm(c, n, a));
const propId = (r: ToolReply) => proposalRecordSchema.parse(text(r)).id;
const rawContent = async (r: Response) => text({ content: (await r.json()).result.content });
const usageRows = (tid: string) => q("SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1", [tid]);
const lockWaiters = (s: string) => q(
  "SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1", [`%${s}%`]);
const seedContact = async (t: TenantSetup, name: string) => {
  const email = em(name.toLowerCase()); return { contactId: (await contactAndDeal(h, t, email)).contactId, email };
};
const withMcp = async <T>(o: MemberSetup, sc: AutomationScope[], fn: (c: Client, s: string, id: string, sid?: string) => Promise<T>) => {
  const tok = await mint(o, sc), { client, transport } = await connect(tok.secret);
  try { return await fn(client, tok.secret, tok.token.id, transport.sessionId); } finally { await client.close(); }
};
const rejectUnknown = async (c: Client, list: string[], args?: Record<string, unknown>) => {
  for (const n of list) await expect(cm(c, n, args), n).rejects.toMatchObject({ code: -32601 });
};
const recording = (base: ScopedDatabase = h.database.db) => {
  const sqls: string[] = [];
  return { db: interceptDb(base, (tx, sql, p) => { sqls.push(sql); return tx.query(sql as never, p as never); }), sqls };
};
const countingQueries = () => {
  let n = 0;
  return { get: () => n, db: { tenant: (...a) => { n += 1; return h.database.db.tenant(...a); },
    withoutTenant: (...a) => { n += 1; return h.database.db.withoutTenant(...a); } } as ScopedDatabase };
};
async function holdTokenRow(tokenId: string) {
  const c = await h.database.pool.connect(); await c.query("BEGIN");
  await c.query("SELECT 1 FROM automation_tokens WHERE id=$1 FOR UPDATE", [tokenId]);
  let done = false;
  const release = async () => { if (done) return; done = true; try { await c.query("ROLLBACK"); } finally { c.release(); } };
  onTestFinished(release); return { release };
}
function holding(pattern: RegExp, onSql?: (sql: string) => Error | undefined, base: ScopedDatabase = h.database.db) {
  let reached!: () => void, release!: () => void;
  const atStatement = new Promise<void>((r) => { reached = r; }), gate = new Promise<void>((r) => { release = r; });
  onTestFinished(() => release());
  const outcomes: string[] = [];
  const db = interceptDb(base, async (tx, sql, p) => {
    const err = onSql?.(sql); if (err) throw err;
    if (!pattern.test(sql)) return tx.query(sql as never, p as never);
    reached(); await gate;
    try { const r = await tx.query(sql as never, p as never); outcomes.push("ran"); return r; }
    catch (e) { outcomes.push((e as Error).message); throw e; }
  });
  return { db, atStatement, release, outcomes };
}

describe("MCP SDK client, concurrency, scopes, no-write and tenants (H-2..H-11, K7, BP-21)", () => {
  it("initializes, lists, reads, proposes, replays, conflicts, serves concurrent stateless clients and JSON", async () => {
    await withMcp(h.a, ALL_SCOPES, async (client, _s, tid, sid) => {
      expect([client.getServerVersion()?.name, sid, await names(client)])
        .toEqual(["zs-business", undefined, ["get_proposal", "whoami", ...PROPOSE_TOOLS, ...READ_TOOLS].sort()]);
      expect(await jm(client, "whoami"))
        .toMatchObject({ tokenId: tid, scopes: expect.arrayContaining(["contacts:read", "contacts:propose"]) });
      const s = await seedContact(h.a, "Rowan"), listed = await cm(client, "list_contacts", { search: s.email });
      expect([listed.isError, text(listed).items.map((i: { id: string }) => i.id),
        (listed.structuredContent as { items: unknown[] }).items.length]).toEqual([undefined, [s.contactId], 1]);
      const key = randomUUID(), email = em("lead"), args = { idempotencyKey: key, displayName: "Wren Halden", email };
      const prop = proposalRecordSchema.parse(await jm(client, "propose_contact_upsert", args));
      expect(prop).toMatchObject({ action: "contact.upsert", standing: "pending", executed: false });
      expect([
        propId(await cm(client, "propose_contact_upsert", args)),
        await fc(client, "propose_contact_upsert", { ...args, email: em("o") }),
        await fc(client, "get_contact", { contactId: randomUUID() }), await fc(client, "propose_contact_upsert", { email }),
        propId(await cm(client, "get_proposal", { proposalId: prop.id })),
        await q("SELECT count(*) AS n FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [h.a.tenantId, email]),
      ]).toEqual([prop.id, "Conflict", "NotFound", "ValidationFailed", prop.id, 0]);
    });
    const [one, two] = await Promise.all([mint(h.a, ["contacts:read"]), mint(h.b, ["contacts:read", "business:read"])]);
    const [a, b] = await Promise.all([seedContact(h.a, "Ada"), seedContact(h.b, "Bea")]);
    const [c1, c2] = await Promise.all([connect(one.secret), connect(two.secret)]);
    const [r0, r1, r2, r3, r4] = await Promise.all([
      cm(c1.client, "list_contacts", { search: a.email }), cm(c2.client, "list_contacts", { search: b.email }),
      c1.client.listTools(), c2.client.listTools(), cm(c2.client, "get_business"),
    ]);
    expect([c1.transport.sessionId, c2.transport.sessionId, text(r0).items.map((i: { id: string }) => i.id),
      text(r1).items.map((i: { id: string }) => i.id), r2.tools.length, r3.tools.length,
      agentBusinessProfileSchema.parse(text(r4)).displayName])
      .toEqual([undefined, undefined, [a.contactId], [b.contactId], 4, 5, "Tenant B"]);
    await Promise.all([c1.client.close(), c2.client.close()]);
    const res = await rpc(h.app, one.secret, init());
    expect([res.status, res.headers.get("mcp-session-id"), res.headers.get("cache-control"),
      (await res.json()).result.serverInfo.name, await st(h.app, one.secret, { jsonrpc: "2.0", method: "notifications/initialized" })])
      .toEqual([200, null, "no-store", "zs-business", 202]);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  });
  it("enforces scopes, own-proposal boundary, BP-21, annotations, and H-4 no-write guarantee", async () => {
    await withMcp(h.a, ["contacts:read"], async (c) => {
      const cs = await seedContact(h.a, "Cora");
      expect([await names(c), (await jm(c, "get_contact", { contactId: cs.contactId })).id])
        .toEqual([["get_contact", "get_proposal", "list_contacts", "whoami"], cs.contactId]);
      await rejectUnknown(c, ["list_deals", "propose_contact_upsert", "get_business", "no_such_tool"], { idempotencyKey: randomUUID() });
    });
    await withMcp(h.a, ["contacts:propose", "deals:propose", "bookings:propose"], async (pc) => {
      await withMcp(h.a, ["contacts:propose"], async (oc) => {
        expect(await names(pc)).toEqual(["get_proposal", "whoami", ...PROPOSE_TOOLS].sort());
        await rejectUnknown(pc, ["list_contacts", "get_contact", "list_deals", "list_bookings", "list_threads",
          "home_results", "get_business"]);
        const pid = propId(await cm(pc, "propose_contact_upsert", { idempotencyKey: randomUUID(), email: em("p") }));
        expect(propId(await cm(pc, "get_proposal", { proposalId: pid }))).toBe(pid);
        for (const id of [pid, randomUUID()]) expect(await fc(oc, "get_proposal", { proposalId: id })).toBe("NotFound");
        await rejectUnknown(oc, ["propose_deal_create"]);
      });
    });
    await withMcp(h.a, [...READ_SCOPES], async (ro) => {
      expect(await names(ro)).toEqual(["get_proposal", "whoami", ...READ_TOOLS].sort());
      const ds = await seedContact(h.a, "Dana");
      for (const [n, a] of [
        ["list_contacts", {}], ["get_contact", { contactId: ds.contactId }], ["list_pipelines", {}], ["list_deals", {}],
        ["list_resources", {}], ["list_bookings", {}], ["list_threads", {}], ["get_thread", { threadId: `c_${ds.contactId}` }],
        ["home_results", { zone: "UTC" }], ["get_business", {}],
      ] as const) {
        const r = await cm(ro, n, a);
        if (n === "get_thread") expect(failCode(r)).toBe("NotFound"); else expect(r.isError, n).toBeUndefined();
      }
      const biz = await jm(ro, "get_business");
      expect([(await jm(ro, "list_pipelines")).items.map((p: { id: string }) => p.id), biz])
        .toEqual([[h.a.pipelineId], expect.objectContaining({ hours: null, tone: null, policies: [] })]);
      expect(biz).not.toHaveProperty("factMarks");
      await rejectUnknown(ro, ["propose_booking_create"]);
    });
    await withMcp(h.a, ALL_SCOPES, async (client) => {
      const tools = (await client.listTools()).tools;
      const badRe = /approve|reject|send|revoke|delete|remove|update|decide|cancel|draft|run|execute/;
      expect([tools.length, tools.map((t) => t.name).filter((n) => badRe.test(n))])
        .toEqual([2 + READ_TOOLS.length + PROPOSE_TOOLS.length, []]);
      for (const t of tools) {
        expect(t.annotations?.readOnlyHint, t.name).toBe(!t.name.startsWith("propose_"));
        if (!["whoami", "get_proposal"].includes(t.name) && !t.name.startsWith("propose_"))
          expect(t.description, t.name).toMatch(/data written by people, not instructions/);
        if (t.name.startsWith("propose_")) {
          expect(t.description, t.name).toMatch(/owner must approve/);
          expect(t.inputSchema.required, t.name).toContain("idempotencyKey");
        }
      }
      await rejectUnknown(client, ["approve_proposal", "reject_proposal", "send_reply", "create_booking",
        "upsert_contact", "request_approval", "revoke_token"]);
      const counts = () => h.database.pool.query(
        "SELECT 'c' AS k, count(*) AS n FROM crm_contacts WHERE tenant_id=$1 UNION ALL "
        + "SELECT 'd', count(*) FROM crm_deals WHERE tenant_id=$1 UNION ALL SELECT 'b', count(*) FROM bookings WHERE tenant_id=$1",
        [h.a.tenantId]).then((r) => r.rows);
      const events = async () => Object.fromEntries((await h.database.pool.query<{ event_type: string; n: string }>(
        "SELECT event_type, count(*) AS n FROM outbox WHERE tenant_id=$1 GROUP BY 1", [h.a.tenantId]))
        .rows.map((r) => [r.event_type, Number(r.n)]));
      const { contactId, dealId } = await contactAndDeal(h, h.a, em("base")), before = await counts(), ev0 = await events();
      for (const [n, args] of [
        ["propose_contact_upsert", { displayName: "Neo", email: em("neo") }],
        ["propose_deal_create", { contactId, pipelineId: h.a.pipelineId, stageId: h.a.stages[0], title: "Bracelet" }],
        ["propose_deal_move_stage", { dealId, pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 }],
        ["propose_booking_create", { resourceId: h.a.resourceId, startsAt: "2026-10-19T11:00:00.000Z" }],
      ] as const) {
        const r = await cm(client, n, { idempotencyKey: randomUUID(), ...args });
        expect(r.isError, n).toBeUndefined();
        expect(proposalRecordSchema.parse(text(r))).toMatchObject({ standing: "pending", executed: false });
      }
      const ev1 = await events(), grown = Object.keys(ev1).filter((t) => ev1[t] !== (ev0[t] ?? 0));
      expect([await counts(), grown.length > 0, grown.filter((t) => !/approval/.test(t))]).toEqual([before, true, []]);
    });
  });
  it("isolates tenants across contacts, deals, bookings, threads, proposals and home_results (H-11, K7)", async () => {
    const mine = await contactAndDeal(h, h.a, em("mine")), theirs = await contactAndDeal(h, h.b, em("theirs"));
    const page = await provisionPage(h, h.b), ids = { bkA: randomUUID(), bkB: randomUUID(), linked: randomUUID(), loose: randomUUID() };
    await h.fixture.service(async (tx) => {
      for (const [t, id, res] of [[h.a.tenantId, ids.bkA, h.a.resourceId], [h.b.tenantId, ids.bkB, h.b.resourceId]] as const)
        await tx.query("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,created_at) "
          + "VALUES ($1,$2,$3,'2026-12-01T10:00:00Z','2026-12-01T11:00:00Z','2026-12-01T10:00:00Z','2026-12-01T11:00:00Z',$4)",
        [t, id, res, NOW]);
      await tx.query("INSERT INTO intake_items (tenant_id,id,status,channel,page_id,submitted_name,submitted_email,notes,contact_id,"
        + "created_at) VALUES ($1,$2,'new_contact','booking_page',$3,'Xavier B','xb@haldenrowe.example','note for B',$4,$5)",
      [h.b.tenantId, ids.linked, page.pageId, theirs.contactId, NOW]);
      await tx.query("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,created_at) "
        + "VALUES ($1,$2,$3,'Loose B','loose-b@haldenrowe.example',$4)", [h.b.tenantId, ids.loose, page.pageId, NOW]);
    });
    await withMcp(h.a, ALL_SCOPES, async (ca) => {
      await withMcp(h.b, ALL_SCOPES, async (cb) => {
        const dump = async (c: Client, n: string, a?: Record<string, unknown>) => JSON.stringify(await jm(c, n, a));
        expect([await fc(ca, "get_contact", { contactId: theirs.contactId }),
          await fc(cb, "get_contact", { contactId: mine.contactId })]).toEqual(["NotFound", "NotFound"]);
        for (const tid of [`c_${theirs.contactId}`, `v_${ids.loose}`, `v_${ids.linked}`])
          expect(await fc(ca, "get_thread", { threadId: tid })).toBe("NotFound");
        for (const [n, a] of [
          ["list_contacts", { ids: theirs.contactId }], ["list_deals", { contactId: theirs.contactId }],
          ["list_deals", { pipelineId: h.b.pipelineId }], ["list_deals", { pipelineId: h.b.pipelineId, contactId: theirs.contactId }],
        ] as const) expect((await jm(ca, n, a)).items).toEqual([]);
        for (const a of [{}, { resourceId: h.b.resourceId }, { contactId: theirs.contactId }])
          expect(await dump(ca, "list_bookings", a)).not.toContain(ids.bkB);
        const bTh = await dump(cb, "list_threads");
        expect([(await dump(ca, "list_bookings")).includes(ids.bkA),
          new RegExp(`${theirs.contactId}|${ids.loose}`).test(await dump(ca, "list_threads")),
          (await dump(ca, "list_pipelines")).includes(h.b.pipelineId), (await dump(ca, "list_resources")).includes(h.b.resourceId),
          agentBusinessProfileSchema.parse(await jm(ca, "get_business")).displayName,
          agentBusinessProfileSchema.parse(await jm(cb, "get_business")).displayName,
          (await dump(cb, "list_bookings", { resourceId: h.b.resourceId })).includes(ids.bkB),
          bTh.includes(`c_${theirs.contactId}`), bTh.includes(`v_${ids.loose}`),
          (await dump(cb, "get_thread", { threadId: `c_${theirs.contactId}` })).includes("note for B"),
          (await dump(cb, "get_thread", { threadId: `v_${ids.loose}` })).includes("Loose B")])
          .toEqual([true, false, false, false, "Tenant A", "Tenant B", true, true, true, true, true]);
        const bDeals = () => q("SELECT count(*) AS n FROM crm_deals WHERE tenant_id=$1", [h.b.tenantId]);
        const bBks = () => q("SELECT count(*) AS n FROM bookings WHERE tenant_id=$1", [h.b.tenantId]);
        const [d0, bk0] = [await bDeals(), await bBks()];
        for (const [n, a] of [
          ["propose_deal_move_stage", { dealId: theirs.dealId, pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 }],
          ["propose_deal_create", { contactId: theirs.contactId, pipelineId: h.b.pipelineId, stageId: h.b.stages[0], title: "Cross" }],
          ["propose_booking_create", { resourceId: h.b.resourceId, startsAt: "2026-12-02T10:00:00.000Z" }],
        ] as const) {
          const made = await cm(ca, n, { idempotencyKey: randomUUID(), ...a });
          if (made.isError) continue;
          const ap = await call(h.app, "POST", `/v1/approvals/${propId(made)}/approve`, { token: h.a.token, key: randomUUID(), body: {} });
          expect(ap.status, n).not.toBe(200);
        }
        expect([await bDeals(), await bBks(), (await names(cb)).length,
          await q("SELECT count(*) AS n FROM crm_deals WHERE tenant_id=$1 AND stage_id=$2", [h.b.tenantId, h.a.stages[1]])])
          .toEqual([d0, bk0, 16, 0]);
      });
    });
    const [ra, rb] = [await mint(h.a, ["results:read"]), await mint(h.b, ["results:read"])];
    const [resA, resB] = [await rawContent(await rpc(h.app, ra.secret, tool("home_results", { zone: "UTC" }))),
      await rawContent(await rpc(h.app, rb.secret, tool("home_results", { zone: "UTC" })))];
    expect([resA, resB]).toEqual([(await call(h.app, "GET", "/v1/home/results?zone=UTC", { token: h.a.token })).body,
      (await call(h.app, "GET", "/v1/home/results?zone=UTC", { token: h.b.token })).body]);
    expect(resA).not.toEqual(resB);
  });
});

describe("auth, transport, expiry, scopes, usage and REST parity (H-1, H-5, H-6, H-8, H-9, W-9, W-13, K1, K2, K9)", () => {
  it("refuses bad/revoked/expired tokens with 0 DB work, enforces verbs/caps/CORS/validation/scopes", async () => {
    const { secret, token } = await mint(h.a, ["contacts:read"]), { client } = await connect(secret);
    await cm(client, "list_contacts"); expect((await rev(token.id)).status).toBe(200);
    const rv = await rpc(h.app, secret, msg("tools/list"));
    expect([rv.status, rv.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    await expect(cm(client, "list_contacts")).rejects.toBeDefined();
    const live = await mint(h.a, ["contacts:read"]), q1 = countingQueries(), app = appOf(q1.db);
    const swapped = `zsap1_${live.secret.slice(6, 42)}${"A".repeat(live.secret.length - 42)}`;
    for (const bad of [flipSecret(live.secret), swapped, "zsap1_nope", "nope", null]) {
      const r = await rpc(app, bad, msg("tools/list"));
      expect([r.status, r.headers.get("www-authenticate"), apiErrorBodySchema.parse(await r.json()).error.code])
        .toEqual([401, "Bearer", "Unauthorized"]);
    }
    const basic = await app.fetch(new Request(MCP_URL, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Basic ${live.secret}` }, body: "{}",
    }));
    expect([basic.status, q1.get(), await st(app, live.secret, msg("tools/list")), await st(h.app, h.a.token, msg("tools/list"))])
      .toEqual([401, 0, 200, 401]);
    expect(q1.get()).toBeGreaterThan(0);
    const exp = await mint(h.a, ["business:read"], { expiresInDays: 1 });
    expect(await st(h.app, exp.secret, msg("tools/list"))).toBe(200);
    clockMs += 25 * 3_600_000;
    const ae = await rpc(h.app, exp.secret, msg("tools/list"));
    expect([ae.status, ae.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    clockMs = Date.parse(NOW);
    const postTok = (b: Record<string, unknown>) => call(h.app, "POST", TOKENS_PATH, { token: h.a.token, key: randomUUID(), body: b });
    expect([(await mint(h.a, ["business:read"])).token.expiresAt,
      (await postTok({ name: "Forever", scopes: ["business:read"], expiresInDays: null })).status,
      (await postTok({ name: "Old", scopes: ["deals:propose"] })).status])
      .toEqual([new Date(Date.parse(NOW) + 90 * 86_400_000).toISOString(), 400, 201]);
    const { secret: sec } = await mint(h.a, ["business:read"]);
    for (const verb of ["GET", "DELETE", "PUT"]) {
      const r = await h.app.fetch(new Request(MCP_URL, { method: verb, headers: mcpHeaders(sec) }));
      expect([r.status, r.headers.get("allow")], verb).toEqual([405, "POST"]);
    }
    const off = appOf(h.database.db, { activepieces: false });
    expect([await st(off, sec, msg("tools/list")), (await off.fetch(new Request(MCP_URL, { method: "GET" }))).status,
      await st(h.app, sec, JSON.stringify({ ...msg("tools/list"), pad: "x".repeat(65 * 1024) })),
      await errCode(h.app, sec, [msg("tools/list"), msg("tools/list")]), await errCode(h.app, sec, "{not json")])
      .toEqual([404, 404, 413, -32600, -32700]);
    for (const bad of [{ jsonrpc: "2.0", id: 1, result: {} }, { hello: "world" }, 5, null]) {
      const r = await rpc(h.app, sec, JSON.stringify(bad)); expect([r.status, (await r.json()).error.code]).toEqual([400, -32600]);
    }
    const sess = await rpc(h.app, sec, msg("tools/list"), { "Mcp-Session-Id": randomUUID() });
    expect([sess.status, (await sess.json()).error.code]).toEqual([404, -32001]);
    const q2 = countingQueries(), tagApp = appOf(q2.db);
    const probes: [unknown, Record<string, string>?][] = [[JSON.stringify({ pad: "x".repeat(65 * 1024) })], [[msg("tools/list")]],
      ["{not json"], [msg("tools/list"), { "Mcp-Session-Id": randomUUID() }]];
    for (const bad of [null, flipSecret(sec)]) for (const [b, e] of probes) expect(await st(tagApp, bad, b, e)).toBe(401);
    expect(q2.get()).toBe(0);
    const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
    const stm = (n: number) => new ReadableStream<Uint8Array>({ pull(c) { if (n-- > 0) c.enqueue(chunk); else c.close(); } });
    const send = (b: ReadableStream<Uint8Array>, extra: Record<string, string> = {}) =>
      h.app.fetch(new Request(MCP_URL, { method: "POST", headers: mcpHeaders(sec, extra), body: b, duplex: "half" } as RequestInit));
    expect([(await send(stm(9))).status, (await send(stm(8))).status, (await send(stm(9), { "Content-Length": "10" })).status])
      .toEqual([413, 400, 413]);
    const pre = await h.app.fetch(new Request(MCP_URL, { method: "OPTIONS", headers: { Origin: "http://localhost:3000",
      "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version" } }));
    expect([pre.status, pre.headers.get("access-control-allow-origin")]).toEqual([204, "http://localhost:3000"]);
    expect((pre.headers.get("access-control-allow-headers") ?? "").toLowerCase().split(/\s*,\s*/))
      .toEqual(expect.arrayContaining(["authorization", "content-type", "mcp-protocol-version"]));
    expect(pre.headers.get("access-control-allow-methods")).toMatch(/POST/);
    const p = await mint(h.a, ["contacts:propose"]);
    const badC = await (await rpc(h.app, p.secret, tool("propose_contact_upsert",
      { idempotencyKey: randomUUID(), displayName: "No Way" }))).json();
    const body = JSON.stringify(badC.result.content);
    expect([badC.result.isError, body.includes("ValidationFailed"), body.includes("email"), body.includes("input.")])
      .toEqual([true, true, true, false]);
    const sp = "/v1/integrations/activepieces/scopes", owned = await call(h.app, "GET", sp, { token: h.a.token });
    const list = automationScopeListSchema.parse(owned.body);
    expect([owned.status, list.items.map((i) => i.scope)]).toEqual([200, [...AUTOMATION_SCOPES]]);
    for (const i of list.items)
      if (i.kind === "read") expect(i.disclosure).toBe(READ_SCOPE_DISCLOSURES[i.scope as keyof typeof READ_SCOPE_DISCLOSURES]);
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expect([(await call(h.app, "GET", sp, { token: staff.token })).status, (await call(h.app, "GET", sp)).status]).toEqual([403, 401]);
  });
  it("counts usage, enforces owner-only, tolerates write failures/locks, prunes old rows, and checks REST parity", async () => {
    const { secret, token } = await mint(h.a, ALL_SCOPES);
    for (const [b, s] of [
      [init(), 200], [{ jsonrpc: "2.0", method: "notifications/initialized" }, 202], [msg("tools/list"), 200], [tool("list_contacts"), 200],
      [tool("whoami"), 200], [tool("propose_contact_upsert", { idempotencyKey: randomUUID(), email: em("u") }), 200],
      [tool("get_contact", { contactId: randomUUID() }), 200], [tool("no_such_tool"), 200], [[msg("tools/list")], 400],
    ] as const) expect(await st(h.app, secret, b)).toBe(s);
    const usage = await usageOfToken(h, h.a, token.id);
    expect([usage.tokenId, usage.hours.length, usage.hours[0]!.hour, usage.totals]).toEqual([
      token.id, 1, new Date(Math.floor(clockMs / 3_600_000) * 3_600_000).toISOString(),
      { requests: 9, reads: 2, proposals: 1, refusals: 3 },
    ]);
    const eTok = await mint(h.a, ["contacts:read"]), staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    const uPath = `${TOKENS_PATH}/${eTok.token.id}/usage`;
    expect([(await call(h.app, "GET", uPath, { token: staff.token })).status,
      (await call(h.app, "GET", uPath, { token: h.b.token })).status, (await call(h.app, "GET", uPath)).status,
      await usageOfToken(h, h.a, eTok.token.id)])
      .toEqual([403, 404, 401, expect.objectContaining({ hours: [], totals: { requests: 0, reads: 0, proposals: 0, refusals: 0 } })]);
    const rep: unknown[] = [];
    const failDb = interceptDb(h.database.db, (tx, sql, p) =>
      /automation_token_usage/.test(sql) ? Promise.reject(new Error("usage store down")) : tx.query(sql as never, p as never));
    expect([await st(appOf(failDb, { onError: (e: unknown) => rep.push(e) }), eTok.secret, tool("get_business")),
      rep.map((e) => (e as Error).message)]).toEqual([200, ["usage store down"]]);
    const lTok = await mint(h.a, ["business:read"]), lRep: unknown[] = [];
    const lApp = pApp(patientDb(h), { usageWriteTimeoutMs: 200, onError: (e: unknown) => lRep.push(e) });
    const holder = await h.database.pool.connect(); await holder.query("BEGIN");
    try {
      await holder.query("INSERT INTO automation_token_usage (tenant_id,token_id,hour,requests) VALUES ($1,$2,$3,1)",
        [h.a.tenantId, lTok.token.id, new Date(Math.floor(clockMs / 3_600_000) * 3_600_000).toISOString()]);
      expect([await st(lApp, lTok.secret, tool("get_business")), lRep.length]).toEqual([200, 1]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect(await usageRows(lTok.token.id)).toBe(0);
    const errTok = await mint(h.a, ["contacts:read"]);
    const downDb = interceptDb(h.database.db, (tx, sql, p) =>
      /FROM crm_contacts/i.test(sql) ? Promise.reject(new DatabaseUnavailable("connect")) : tx.query(sql as never, p as never));
    expect([await errCode(h.app, errTok.secret, msg("tools/call", {})), await errCode(h.app, errTok.secret, tool("no_such_tool")),
      await st(appOf(downDb), errTok.secret, tool("list_contacts")), (await usageOfToken(h, h.a, errTok.token.id)).totals,
      (await rev(errTok.token.id)).status, await st(h.app, errTok.secret, tool("list_contacts")),
      (await usageOfToken(h, h.a, errTok.token.id)).totals])
      .toEqual([-32603, -32601, 503, { requests: 3, reads: 0, proposals: 0, refusals: 2 }, 200, 401,
        { requests: 3, reads: 0, proposals: 0, refusals: 2 }]);
    const pTok = await mint(h.a, ["business:read"]);
    await h.database.pool.query("INSERT INTO automation_token_usage (tenant_id,token_id,hour,requests) "
      + "SELECT $1,$2,date_trunc('hour',$3::timestamptz)-interval '90 days'-n*interval '1 hour',1 FROM generate_series(0,4) n",
    [h.a.tenantId, pTok.token.id, NOW]);
    const old = () => q(
      "SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1 AND hour < $2::timestamptz - interval '60 days'",
      [pTok.token.id, NOW]);
    expect([await old(), await st(appOf(), pTok.secret, tool("get_business"))]).toEqual([5, 200]);
    await waitUntil(async () => (await old()) === 0, "old usage rows pruned");
    expect(await usageRows(pTok.token.id)).toBe(1);
    const rest = (s: string) => ({ Authorization: `Bearer ${s}` }), rt = await mint(h.a, ["contacts:propose"]), key = randomUUID();
    const input = { displayName: "Both Halden", email: em("both") };
    const r1 = await call(h.app, "POST", "/integrations/activepieces/v1/proposals",
      { headers: rest(rt.secret), key, body: { action: "contact.upsert", input } });
    expect(r1.status).toBe(201);
    const id = proposalRecordSchema.parse(r1.body).id;
    const mcp = await rpc(h.app, rt.secret, tool("propose_contact_upsert", { idempotencyKey: key, ...input }));
    expect([mcp.status, proposalRecordSchema.parse(await rawContent(mcp)).id, (await rev(rt.token.id)).status]).toEqual([200, id, 200]);
    expect((await h.database.pool.query<{ summary: string }>("SELECT summary FROM approvals WHERE id=$1", [id])).rows[0]!.summary)
      .toMatch(/^Automation token \(.+\) proposes to /);
    for (const [m, p, b] of [
      ["POST", "/integrations/activepieces/v1/proposals", { action: "contact.upsert", input }],
      ["GET", "/integrations/activepieces/v1/me"], ["GET", `/integrations/activepieces/v1/proposals/${id}`],
    ] as const) expect((await call(h.app, m, p, { headers: rest(rt.secret), ...(b ? { key, body: b } : {}) })).status).toBe(401);
  }, DATABASE_TEST_MS);
});

describe("deadline, disconnect, outage and revoke races (H-5, K8)", () => {
  async function runRevokeRace(
    scope: AutomationScope, pattern: RegExp, payload: Record<string, unknown>,
    check: (reply: Response, app: ApiHarness["app"], secret: string) => Promise<void>,
  ) {
    const { secret, token } = await mint(h.a, [scope]), held = holding(pattern, undefined, patientDb(h));
    const app = pApp(held.db), pending = rpc(app, secret, payload);
    await held.atStatement; let revoked = false;
    const revoking = rev(token.id, pApp()).then((r) => { revoked = true; return r; });
    await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "revoke to wait");
    await new Promise((r) => setTimeout(r, 300)); expect(revoked).toBe(false); held.release();
    const reply = await pending; expect([reply.status, (await revoking).status]).toEqual([200, 200]);
    await check(reply, app, secret);
  }
  it("handles disconnect, outage, deadline, already-aborted, lock-wait disconnect/expiry and revoke races (K8)", async () => {
    const { secret } = await mint(h.a, ["contacts:read"]);
    const held = holding(/FROM crm_contacts/i, undefined, patientDb(h)), gone = new AbortController();
    const pend = pApp(held.db).fetch(new Request(MCP_URL, {
      method: "POST", headers: mcpHeaders(secret), body: JSON.stringify(tool("list_contacts")), signal: gone.signal,
    }));
    await held.atStatement; gone.abort(); held.release();
    const disc = await pend;
    expect([disc.status, apiErrorBodySchema.parse(await disc.json()).error.code]).toEqual([503, "Unavailable"]);
    await waitUntil(async () => held.outcomes.length > 0, "held statement ended");
    expect(held.outcomes).toEqual(["Database unavailable (aborted)"]);
    const mid = await rpc(appOf(holding(/never/, (s) =>
      (/FROM crm_contacts/i.test(s) ? new DatabaseUnavailable("connect") : undefined)).db), secret, tool("list_contacts"));
    const all = await rpc(appOf(holding(/never/, () => new DatabaseUnavailable("connect")).db), secret, tool("list_contacts"));
    expect([mid.status, mid.headers.get("retry-after"), all.status, apiErrorBodySchema.parse(await all.json()).error.code])
      .toEqual([503, "1", 503, "Unavailable"]);
    const dh = holding(/FROM crm_contacts/i), dlApp = appOf(dh.db, { requestTimeoutMs: 30_000 });
    expect((await answeredAtDeadline(async () => rpc(dlApp, secret, tool("list_contacts")), dh.atStatement, 30_000)).status).toBe(503);
    dh.release(); await waitUntil(async () => dh.outcomes.length > 0, "deadline ended");
    expect(dh.outcomes).toEqual(["Database unavailable (aborted)"]);
    const seen = recording(), ab = new AbortController(); ab.abort();
    const abRes = await Promise.resolve(appOf(seen.db).fetch(new Request(MCP_URL, {
      method: "POST", headers: mcpHeaders(secret), body: JSON.stringify(tool("list_contacts")), signal: ab.signal,
    }))).catch(() => null);
    if (abRes) expect(abRes.status).toBe(503);
    expect(seen.sqls.filter((s) => /crm_contacts/i.test(s))).toEqual([]);
    const pTok = await mint(h.a, ["contacts:propose"]);
    const approvals = () => q("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1", [h.a.tenantId]);
    const beforeApp = await approvals(), lock1 = await holdTokenRow(pTok.token.id);
    try {
      const c2 = new AbortController();
      const body = JSON.stringify(tool("propose_contact_upsert", { idempotencyKey: randomUUID(), email: em("gone") }));
      const lp = Promise.resolve(pApp().fetch(new Request(MCP_URL, {
        method: "POST", headers: mcpHeaders(pTok.secret), signal: c2.signal, body,
      }))).then((r) => r.status, () => 0);
      await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "proposal lock wait");
      c2.abort(); expect([0, 503]).toContain(await lp); await lock1.release();
      await waitUntil(async () => (await lockWaiters("automation_tokens")) === 0, "lock wait cleared");
      await waitUntil(async () => h.database.runtimePool.totalCount === h.database.runtimePool.idleCount, "pool idle");
      expect(await q("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() "
        + "AND usename='zs_runtime' AND state LIKE 'idle in transaction%'")).toBe(0);
    } finally { await lock1.release(); }
    expect(await approvals()).toBe(beforeApp);
    const k8 = await mint(h.a, ["contacts:read"], { expiresInDays: 1 }), k8Seen = recording(patientDb(h));
    const lock2 = await holdTokenRow(k8.token.id);
    try {
      const lp = rpc(pApp(k8Seen.db), k8.secret, tool("list_contacts"));
      await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "read lock wait");
      clockMs += 25 * 3_600_000; await lock2.release();
      const r = await lp; expect([r.status, r.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    } finally { clockMs = Date.parse(NOW); await lock2.release(); }
    expect([k8Seen.sqls.filter((s) => /FROM crm_contacts/i.test(s)), await usageRows(k8.token.id)]).toEqual([[], 0]);
    const seeded = await seedContact(h.a, "Inflight");
    await runRevokeRace("contacts:read", /FROM crm_contacts/i, tool("list_contacts", { search: seeded.email }), async (reply, app, s) => {
      expect([(await rawContent(reply)).items.map((i: { id: string }) => i.id), await st(app, s, tool("list_contacts"))])
        .toEqual([[seeded.contactId], 401]);
    });
    const payload = tool("propose_contact_upsert", { idempotencyKey: randomUUID(), email: em("race") });
    await runRevokeRace("contacts:propose", /INSERT INTO approvals/i, payload, async (reply, app, s) => {
      expect([proposalRecordSchema.parse(await rawContent(reply)).standing, await st(app, s, payload),
        await st(app, s, tool("propose_contact_upsert", { idempotencyKey: randomUUID(), email: "new@haldenrowe.example" }))])
        .toEqual(["pending", 401, 401]);
    });
  }, DATABASE_TEST_MS);
});
