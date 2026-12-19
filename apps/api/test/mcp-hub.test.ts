// hub-access.md H-3..H-11 over HTTP: MCP SDK client against the real app as zs_runtime on Postgres.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  apiErrorBodySchema, AUTOMATION_SCOPES, automationScopeListSchema, agentBusinessProfileSchema,
  proposalRecordSchema, READ_SCOPE_DISCLOSURES, READ_SCOPES, type AutomationScope,
} from "@zs/contracts";
import { createScopedDatabase, DatabaseUnavailable, type ScopedDatabase } from "@zs/db";
import {
  answeredAtDeadline, appOnDatabase, call, contactAndDeal, createApiHarness, NOW,
  provisionPage, signedInMember, type ApiHarness, type MemberSetup, type TenantSetup, waitUntil,
} from "./helpers.js";
import {
  DATABASE_TEST_MS, flipSecret, interceptDb, MCP_URL, mcpHeaders, mcpPost, mintAutomationToken, PATIENT, usageOfToken,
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
const TOKENS = "/v1/integrations/activepieces/tokens";

let h: ApiHarness, clockMs = Date.parse(NOW), rpcId = 0;
const clock = { now: () => new Date(clockMs) }, minted: { owner: MemberSetup; id: string }[] = [];
const patientDb = () => createScopedDatabase(h.database.runtimePool, PATIENT);
const patientApp = () => appOnDatabase(patientDb(), { clock, requestTimeoutMs: 600_000 });
const msg = (name: string, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: ++rpcId, method: name, params });
const tool = (name: string, args: Record<string, unknown> = {}) => msg("tools/call", { name, arguments: args });
const init = () => msg("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } });
const rpc = (app: ApiHarness["app"], sec: string | null, body: unknown, extra?: Record<string, string>) => mcpPost(app, sec, body, extra);

beforeAll(async () => { h = await createApiHarness({ clock, activepieces: {} }); }, DATABASE_TEST_MS);
afterAll(async () => { await h?.close(); });
afterEach(async () => {
  clockMs = Date.parse(NOW);
  for (const { owner, id } of minted.splice(0))
    await call(h.app, "POST", `${TOKENS}/${id}/revoke`, { token: owner.token, key: randomUUID(), body: {} });
});

const mint = async (owner: MemberSetup, scopes: AutomationScope[], extra: { expiresInDays?: number | null } = {}) => {
  const created = await mintAutomationToken(h, owner, scopes, extra); minted.push({ owner, id: created.token.id }); return created;
};
async function connect(secret: string, app: ApiHarness["app"] = h.app) {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } }, fetch: async (u, i) => app.fetch(new Request(u, i)),
  });
  const client = new Client({ name: "hub-test", version: "1.0.0" });
  await client.connect(transport as Parameters<Client["connect"]>[0]);
  return { client, transport };
}
type ToolReply = { isError?: boolean; content: unknown; structuredContent?: unknown };
const text = (r: ToolReply) => JSON.parse((r.content as { text: string }[])[0]!.text);
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
const callMcp = (c: Client, name: string, args: Record<string, unknown> = {}) =>
  c.callTool({ name, arguments: args }) as Promise<ToolReply>;
const jsonMcp = async (c: Client, name: string, args?: Record<string, unknown>) => text(await callMcp(c, name, args));
const failCode = (r: ToolReply) => { expect(r.isError).toBe(true); return apiErrorBodySchema.parse(text(r)).error.code; };
const propId = (r: ToolReply) => proposalRecordSchema.parse(text(r)).id;
const qCount = async (sql: string, p: unknown[]) => Number((await h.database.pool.query<{ n: string }>(sql, p)).rows[0]!.n);
const usageRows = (tid: string) => qCount("SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1", [tid]);
const lockWaiters = (s: string) => qCount(
  "SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1", [`%${s}%`]);
const revoke = (t: TenantSetup, tid: string, app = h.app) =>
  call(app, "POST", `${TOKENS}/${tid}/revoke`, { token: t.token, key: randomUUID(), body: {} });
const seedContact = async (t: TenantSetup, name: string) => {
  const email = `${name.toLowerCase()}-${randomUUID().slice(0, 6)}@haldenrowe.example`;
  return { contactId: (await contactAndDeal(h, t, email)).contactId, email };
};
const withMcp = async <T>(
  owner: MemberSetup, scopes: AutomationScope[], fn: (c: Client, sec: string, id: string, sid?: string) => Promise<T>,
) => {
  const tok = await mint(owner, scopes), { client, transport } = await connect(tok.secret);
  try { return await fn(client, tok.secret, tok.token.id, transport.sessionId); } finally { await client.close(); }
};
const recording = (base: ScopedDatabase = h.database.db) => {
  const sqls: string[] = [];
  return { db: interceptDb(base, (tx, sql, p) => { sqls.push(sql); return tx.query(sql as never, p as never); }), sqls };
};
const countingQueries = () => {
  let n = 0;
  return {
    get: () => n,
    db: {
      tenant: (...a) => { n += 1; return h.database.db.tenant(...a); },
      withoutTenant: (...a) => { n += 1; return h.database.db.withoutTenant(...a); },
    } as ScopedDatabase,
  };
};
async function holdTokenRow(tokenId: string) {
  const c = await h.database.pool.connect();
  await c.query("BEGIN"); await c.query("SELECT 1 FROM automation_tokens WHERE id=$1 FOR UPDATE", [tokenId]);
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
const rawContent = async (r: Response) => text({ content: (await r.json()).result.content });

describe("MCP SDK client, concurrency and JSON transport (H-5, H-6)", () => {
  it("initializes, lists, reads, proposes, replays, conflicts, errors, and writes no contact", async () => {
    await withMcp(h.a, ALL_SCOPES, async (client, _s, tid, sid) => {
      expect([client.getServerVersion()?.name, sid]).toEqual(["zs-business", undefined]);
      expect(await names(client)).toEqual(["get_proposal", "whoami", ...PROPOSE_TOOLS, ...READ_TOOLS].sort());
      expect(await jsonMcp(client, "whoami"))
        .toMatchObject({ tokenId: tid, scopes: expect.arrayContaining(["contacts:read", "contacts:propose"]) });
      const s = await seedContact(h.a, "Rowan"), listed = await callMcp(client, "list_contacts", { search: s.email });
      expect([listed.isError, text(listed).items.map((i: { id: string }) => i.id),
        (listed.structuredContent as { items: unknown[] }).items.length]).toEqual([undefined, [s.contactId], 1]);
      const key = randomUUID(), email = `lead-${randomUUID().slice(0, 6)}@haldenrowe.example`;
      const args = { idempotencyKey: key, displayName: "Wren Halden", email };
      const prop = proposalRecordSchema.parse(await jsonMcp(client, "propose_contact_upsert", args));
      expect(prop).toMatchObject({ action: "contact.upsert", standing: "pending", executed: false });
      expect(propId(await callMcp(client, "propose_contact_upsert", args))).toBe(prop.id);
      const other = `other-${randomUUID().slice(0, 6)}@haldenrowe.example`;
      expect(failCode(await callMcp(client, "propose_contact_upsert", { ...args, email: other }))).toBe("Conflict");
      expect(failCode(await callMcp(client, "get_contact", { contactId: randomUUID() }))).toBe("NotFound");
      expect(failCode(await callMcp(client, "propose_contact_upsert", { email }))).toBe("ValidationFailed");
      expect(propId(await callMcp(client, "get_proposal", { proposalId: prop.id }))).toBe(prop.id);
      const cSql = "SELECT count(*) AS n FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2";
      expect(await qCount(cSql, [h.a.tenantId, email])).toBe(0);
    });
  });

  it("serves concurrent independent clients statelessly and answers raw JSON without session/stream", async () => {
    const [one, two] = await Promise.all([mint(h.a, ["contacts:read"]), mint(h.b, ["contacts:read", "business:read"])]);
    const [a, b] = await Promise.all([seedContact(h.a, "Ada"), seedContact(h.b, "Bea")]);
    const [c1, c2] = await Promise.all([connect(one.secret), connect(two.secret)]);
    expect([c1.transport.sessionId, c2.transport.sessionId]).toEqual([undefined, undefined]);
    const [r0, r1, r2, r3, r4] = await Promise.all([
      callMcp(c1.client, "list_contacts", { search: a.email }), callMcp(c2.client, "list_contacts", { search: b.email }),
      c1.client.listTools(), c2.client.listTools(), callMcp(c2.client, "get_business"),
    ]);
    expect(text(r0).items.map((i: { id: string }) => i.id)).toEqual([a.contactId]);
    expect(text(r1).items.map((i: { id: string }) => i.id)).toEqual([b.contactId]);
    expect([r2.tools.length, r3.tools.length, agentBusinessProfileSchema.parse(text(r4)).displayName]).toEqual([4, 5, "Tenant B"]);
    await Promise.all([c1.client.close(), c2.client.close()]);
    const res = await rpc(h.app, one.secret, init());
    expect([res.status, res.headers.get("mcp-session-id"), res.headers.get("cache-control")]).toEqual([200, null, "no-store"]);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect((await res.json()).result.serverInfo.name).toBe("zs-business");
    expect((await rpc(h.app, one.secret, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  });
});

describe("scopes, annotations, no-write guarantee and tenants (H-2, H-4, H-6, H-11, K7, BP-21)", () => {
  it("scopes contacts:read, propose-only (own-proposal boundary), read-only (BP-21), all-10 and annotations", async () => {
    await withMcp(h.a, ["contacts:read"], async (c) => {
      expect(await names(c)).toEqual(["get_contact", "get_proposal", "list_contacts", "whoami"]);
      const cs = await seedContact(h.a, "Cora");
      expect((await jsonMcp(c, "get_contact", { contactId: cs.contactId })).id).toBe(cs.contactId);
      for (const n of ["list_deals", "propose_contact_upsert", "get_business", "no_such_tool"])
        await expect(callMcp(c, n, { idempotencyKey: randomUUID() }), n).rejects.toMatchObject({ code: -32601 });
    });
    await withMcp(h.a, ["contacts:propose", "deals:propose", "bookings:propose"], async (pc) => {
      await withMcp(h.a, ["contacts:propose"], async (oc) => {
        expect(await names(pc)).toEqual(["get_proposal", "whoami", ...PROPOSE_TOOLS].sort());
        for (const n of ["list_contacts", "get_contact", "list_deals", "list_bookings", "list_threads", "home_results", "get_business"])
          await expect(callMcp(pc, n), n).rejects.toMatchObject({ code: -32601 });
        const email = `p-${randomUUID().slice(0, 6)}@haldenrowe.example`;
        const pid = propId(await callMcp(pc, "propose_contact_upsert", { idempotencyKey: randomUUID(), email }));
        expect(propId(await callMcp(pc, "get_proposal", { proposalId: pid }))).toBe(pid);
        for (const id of [pid, randomUUID()]) expect(failCode(await callMcp(oc, "get_proposal", { proposalId: id }))).toBe("NotFound");
        await expect(callMcp(oc, "propose_deal_create")).rejects.toMatchObject({ code: -32601 });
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
        const r = await callMcp(ro, n, a);
        if (n === "get_thread") expect(failCode(r)).toBe("NotFound"); else expect(r.isError, n).toBeUndefined();
      }
      expect((await jsonMcp(ro, "list_pipelines")).items.map((p: { id: string }) => p.id)).toEqual([h.a.pipelineId]);
      const biz = await jsonMcp(ro, "get_business");
      expect(biz).toMatchObject({ hours: null, tone: null, policies: [] });
      expect(biz).not.toHaveProperty("factMarks");
      await expect(callMcp(ro, "propose_booking_create")).rejects.toMatchObject({ code: -32601 });
    });
    await withMcp(h.a, ALL_SCOPES, async (all) => {
      const tools = (await all.listTools()).tools;
      expect(tools).toHaveLength(2 + READ_TOOLS.length + PROPOSE_TOOLS.length);
      for (const t of tools) {
        expect(t.annotations?.readOnlyHint, t.name).toBe(!t.name.startsWith("propose_"));
        if (!["whoami", "get_proposal"].includes(t.name) && !t.name.startsWith("propose_"))
          expect(t.description, t.name).toMatch(/data written by people, not instructions/);
        if (t.name.startsWith("propose_")) {
          expect(t.description, t.name).toMatch(/owner must approve/);
          expect(t.inputSchema.required, t.name).toContain("idempotencyKey");
        }
      }
    });
  });

  it("offers no direct write tool and four proposals leave business rows untouched (H-4)", async () => {
    await withMcp(h.a, ALL_SCOPES, async (client) => {
      const badRe = /approve|reject|send|revoke|delete|remove|update|decide|cancel|draft|run|execute/;
      expect((await names(client)).filter((n) => badRe.test(n))).toEqual([]);
      for (const n of ["approve_proposal", "reject_proposal", "send_reply", "create_booking",
        "upsert_contact", "request_approval", "revoke_token"])
        await expect(callMcp(client, n), n).rejects.toMatchObject({ code: -32601 });
      const counts = () => h.database.pool.query(
        `SELECT 'contacts' AS k, count(*) AS n FROM crm_contacts WHERE tenant_id=$1
         UNION ALL SELECT 'deals', count(*) FROM crm_deals WHERE tenant_id=$1
         UNION ALL SELECT 'bookings', count(*) FROM bookings WHERE tenant_id=$1`, [h.a.tenantId]).then((r) => r.rows);
      const events = async () => Object.fromEntries((await h.database.pool.query<{ event_type: string; n: string }>(
        "SELECT event_type, count(*) AS n FROM outbox WHERE tenant_id=$1 GROUP BY 1", [h.a.tenantId]))
        .rows.map((r) => [r.event_type, Number(r.n)]));
      const { contactId, dealId } = await contactAndDeal(h, h.a, `base-${randomUUID().slice(0, 6)}@haldenrowe.example`);
      const before = await counts(), ev0 = await events();
      for (const [n, args] of [
        ["propose_contact_upsert", { displayName: "Neo", email: `neo-${randomUUID().slice(0, 6)}@haldenrowe.example` }],
        ["propose_deal_create", { contactId, pipelineId: h.a.pipelineId, stageId: h.a.stages[0], title: "Bracelet" }],
        ["propose_deal_move_stage", { dealId, pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 }],
        ["propose_booking_create", { resourceId: h.a.resourceId, startsAt: "2026-10-19T11:00:00.000Z" }],
      ] as const) {
        const r = await callMcp(client, n, { idempotencyKey: randomUUID(), ...args });
        expect(r.isError, n).toBeUndefined();
        expect(proposalRecordSchema.parse(text(r))).toMatchObject({ standing: "pending", executed: false });
      }
      expect(await counts()).toEqual(before);
      const ev1 = await events(), grown = Object.keys(ev1).filter((t) => ev1[t] !== (ev0[t] ?? 0));
      expect([grown.length > 0, grown.filter((t) => !/approval/.test(t))]).toEqual([true, []]);
    });
  });

  it("isolates tenants across contacts, deals, bookings, threads, proposals and home_results (H-11, K7)", async () => {
    const mine = await contactAndDeal(h, h.a, `mine-${randomUUID().slice(0, 6)}@haldenrowe.example`);
    const theirs = await contactAndDeal(h, h.b, `theirs-${randomUUID().slice(0, 6)}@haldenrowe.example`);
    const page = await provisionPage(h, h.b);
    const ids = { bkA: randomUUID(), bkB: randomUUID(), linked: randomUUID(), loose: randomUUID() };
    await h.fixture.service(async (tx) => {
      for (const [t, id, res] of [[h.a.tenantId, ids.bkA, h.a.resourceId], [h.b.tenantId, ids.bkB, h.b.resourceId]] as const)
        await tx.query(
          `INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,created_at)
           VALUES ($1,$2,$3,'2026-12-01T10:00:00Z','2026-12-01T11:00:00Z','2026-12-01T10:00:00Z','2026-12-01T11:00:00Z',$4)`,
          [t, id, res, NOW]);
      await tx.query(
        `INSERT INTO intake_items (tenant_id,id,status,channel,page_id,submitted_name,submitted_email,notes,contact_id,created_at)
         VALUES ($1,$2,'new_contact','booking_page',$3,'Xavier B','xb@haldenrowe.example','note for B',$4,$5)`,
        [h.b.tenantId, ids.linked, page.pageId, theirs.contactId, NOW]);
      await tx.query(
        "INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,created_at) "
        + "VALUES ($1,$2,$3,'Loose B','loose-b@haldenrowe.example',$4)", [h.b.tenantId, ids.loose, page.pageId, NOW]);
    });
    await withMcp(h.a, ALL_SCOPES, async (ca) => {
      await withMcp(h.b, ALL_SCOPES, async (cb) => {
        const dump = async (c: Client, n: string, args?: Record<string, unknown>) => JSON.stringify(await jsonMcp(c, n, args));
        expect(failCode(await callMcp(ca, "get_contact", { contactId: theirs.contactId }))).toBe("NotFound");
        expect(failCode(await callMcp(cb, "get_contact", { contactId: mine.contactId }))).toBe("NotFound");
        for (const tid of [`c_${theirs.contactId}`, `v_${ids.loose}`, `v_${ids.linked}`])
          expect(failCode(await callMcp(ca, "get_thread", { threadId: tid }))).toBe("NotFound");
        for (const [n, args] of [
          ["list_contacts", { ids: theirs.contactId }], ["list_deals", { contactId: theirs.contactId }],
          ["list_deals", { pipelineId: h.b.pipelineId }], ["list_deals", { pipelineId: h.b.pipelineId, contactId: theirs.contactId }],
        ] as const) expect((await jsonMcp(ca, n, args)).items).toEqual([]);
        for (const args of [{}, { resourceId: h.b.resourceId }, { contactId: theirs.contactId }])
          expect(await dump(ca, "list_bookings", args)).not.toContain(ids.bkB);
        expect(await dump(ca, "list_bookings")).toContain(ids.bkA);
        expect(await dump(ca, "list_threads")).not.toMatch(new RegExp(`${theirs.contactId}|${ids.loose}`));
        expect(await dump(ca, "list_pipelines")).not.toContain(h.b.pipelineId);
        expect(await dump(ca, "list_resources")).not.toContain(h.b.resourceId);
        expect(agentBusinessProfileSchema.parse(await jsonMcp(ca, "get_business")).displayName).toBe("Tenant A");
        expect(agentBusinessProfileSchema.parse(await jsonMcp(cb, "get_business")).displayName).toBe("Tenant B");
        expect(await dump(cb, "list_bookings", { resourceId: h.b.resourceId })).toContain(ids.bkB);
        const bTh = await dump(cb, "list_threads");
        expect([bTh.includes(`c_${theirs.contactId}`), bTh.includes(`v_${ids.loose}`)]).toEqual([true, true]);
        expect(await dump(cb, "get_thread", { threadId: `c_${theirs.contactId}` })).toContain("note for B");
        expect(await dump(cb, "get_thread", { threadId: `v_${ids.loose}` })).toContain("Loose B");

        const bDeals = () => qCount("SELECT count(*) AS n FROM crm_deals WHERE tenant_id=$1", [h.b.tenantId]);
        const bBks = () => qCount("SELECT count(*) AS n FROM bookings WHERE tenant_id=$1", [h.b.tenantId]);
        const [d0, bk0] = [await bDeals(), await bBks()];
        for (const [n, args] of [
          ["propose_deal_move_stage", { dealId: theirs.dealId, pipelineId: h.a.pipelineId, stageId: h.a.stages[1], expectedRevision: 1 }],
          ["propose_deal_create", { contactId: theirs.contactId, pipelineId: h.b.pipelineId, stageId: h.b.stages[0], title: "Cross" }],
          ["propose_booking_create", { resourceId: h.b.resourceId, startsAt: "2026-12-02T10:00:00.000Z" }],
        ] as const) {
          const made = await callMcp(ca, n, { idempotencyKey: randomUUID(), ...args });
          if (made.isError) continue;
          const app = await call(h.app, "POST", `/v1/approvals/${propId(made)}/approve`, { token: h.a.token, key: randomUUID(), body: {} });
          expect(app.status, n).not.toBe(200);
        }
        expect([await bDeals(), await bBks()]).toEqual([d0, bk0]);
        const sSql = "SELECT count(*) AS n FROM crm_deals WHERE tenant_id=$1 AND stage_id=$2";
        expect(await qCount(sSql, [h.b.tenantId, h.a.stages[1]])).toBe(0);
        expect(await names(cb)).toHaveLength(16);
      });
    });
    const [ra, rb] = [await mint(h.a, ["results:read"]), await mint(h.b, ["results:read"])];
    const [resA, resB] = [await rawContent(await rpc(h.app, ra.secret, tool("home_results", { zone: "UTC" }))),
      await rawContent(await rpc(h.app, rb.secret, tool("home_results", { zone: "UTC" })))];
    expect(resA).toEqual((await call(h.app, "GET", "/v1/home/results?zone=UTC", { token: h.a.token })).body);
    expect(resB).toEqual((await call(h.app, "GET", "/v1/home/results?zone=UTC", { token: h.b.token })).body);
    expect(resA).not.toEqual(resB);
  });
});

describe("auth, transport, expiry and scopes route (H-1, H-5, H-6, H-9, W-9)", () => {
  it("refuses revoked, forged, swapped, Basic, member-session and expired tokens with 0 DB work", async () => {
    const { secret, token } = await mint(h.a, ["contacts:read"]), { client } = await connect(secret);
    await callMcp(client, "list_contacts"); expect((await revoke(h.a, token.id)).status).toBe(200);
    const rev = await rpc(h.app, secret, msg("tools/list"));
    expect([rev.status, rev.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    await expect(callMcp(client, "list_contacts")).rejects.toBeDefined();

    const live = await mint(h.a, ["contacts:read"]), q = countingQueries(), app = appOnDatabase(q.db, { clock });
    const swapped = `zsap1_${live.secret.slice(6, 42)}${"A".repeat(live.secret.length - 42)}`;
    for (const bad of [flipSecret(live.secret), swapped, "zsap1_nope", "nope", null]) {
      const r = await rpc(app, bad, msg("tools/list"));
      expect([r.status, r.headers.get("www-authenticate"), apiErrorBodySchema.parse(await r.json()).error.code])
        .toEqual([401, "Bearer", "Unauthorized"]);
    }
    const basic = await app.fetch(new Request(MCP_URL, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Basic ${live.secret}` }, body: "{}",
    }));
    expect([basic.status, q.get()]).toEqual([401, 0]);
    expect((await rpc(app, live.secret, msg("tools/list"))).status).toBe(200);
    expect(q.get()).toBeGreaterThan(0);
    expect((await rpc(h.app, h.a.token, msg("tools/list"))).status).toBe(401);

    const exp = await mint(h.a, ["business:read"], { expiresInDays: 1 });
    expect((await rpc(h.app, exp.secret, msg("tools/list"))).status).toBe(200);
    clockMs += 25 * 3_600_000;
    const ae = await rpc(h.app, exp.secret, msg("tools/list"));
    expect([ae.status, ae.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    clockMs = Date.parse(NOW);
    expect((await mint(h.a, ["business:read"])).token.expiresAt).toBe(new Date(Date.parse(NOW) + 90 * 86_400_000).toISOString());
    const forever = await call(h.app, "POST", TOKENS, {
      token: h.a.token, key: randomUUID(), body: { name: "Forever", scopes: ["business:read"], expiresInDays: null },
    });
    const oldProp = await call(h.app, "POST", TOKENS, {
      token: h.a.token, key: randomUUID(), body: { name: "Old", scopes: ["deals:propose"] },
    });
    expect([forever.status, oldProp.status]).toEqual([400, 201]);
  });

  it("enforces verbs, off->404, 413/400/session-404, tag-first, streamed 64 KiB cap, CORS, validation and scopes", async () => {
    const { secret } = await mint(h.a, ["business:read"]);
    for (const verb of ["GET", "DELETE", "PUT"]) {
      const r = await h.app.fetch(new Request(MCP_URL, { method: verb, headers: mcpHeaders(secret) }));
      expect([r.status, r.headers.get("allow")], verb).toEqual([405, "POST"]);
    }
    const off = appOnDatabase(h.database.db, { clock, activepieces: false });
    expect([(await rpc(off, secret, msg("tools/list"))).status,
      (await off.fetch(new Request(MCP_URL, { method: "GET" }))).status]).toEqual([404, 404]);
    expect((await rpc(h.app, secret, JSON.stringify({ ...msg("tools/list"), pad: "x".repeat(65 * 1024) }))).status).toBe(413);
    expect((await (await rpc(h.app, secret, [msg("tools/list"), msg("tools/list")])).json()).error.code).toBe(-32600);
    expect((await (await rpc(h.app, secret, "{not json")).json()).error.code).toBe(-32700);
    for (const bad of [{ jsonrpc: "2.0", id: 1, result: {} }, { hello: "world" }, 5, null]) {
      const r = await rpc(h.app, secret, JSON.stringify(bad));
      expect([r.status, (await r.json()).error.code]).toEqual([400, -32600]);
    }
    const sess = await rpc(h.app, secret, msg("tools/list"), { "Mcp-Session-Id": randomUUID() });
    expect([sess.status, (await sess.json()).error.code]).toEqual([404, -32001]);

    const q = countingQueries(), tagApp = appOnDatabase(q.db, { clock }), fg = flipSecret(secret);
    const probes: [unknown, Record<string, string>?][] = [
      [JSON.stringify({ pad: "x".repeat(65 * 1024) })], [[msg("tools/list")]], ["{not json"],
      [msg("tools/list"), { "Mcp-Session-Id": randomUUID() }],
    ];
    for (const bad of [null, fg]) for (const [b, e] of probes) expect((await rpc(tagApp, bad, b, e)).status).toBe(401);
    expect(q.get()).toBe(0);

    const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
    const st = (n: number) => new ReadableStream<Uint8Array>({ pull(c) { if (n-- > 0) c.enqueue(chunk); else c.close(); } });
    const send = (b: ReadableStream<Uint8Array>, extra: Record<string, string> = {}) =>
      h.app.fetch(new Request(MCP_URL, { method: "POST", headers: mcpHeaders(secret, extra), body: b, duplex: "half" } as RequestInit));
    expect([(await send(st(9))).status, (await send(st(8))).status, (await send(st(9), { "Content-Length": "10" })).status])
      .toEqual([413, 400, 413]);

    const pre = await h.app.fetch(new Request(MCP_URL, {
      method: "OPTIONS", headers: {
        Origin: "http://localhost:3000", "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version",
      },
    }));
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
});

describe("usage accounting and REST parity (H-8, W-9, W-13, K1, K2, K9)", () => {
  it("counts usage, enforces owner-only, tolerates write failures/locks, prunes old rows, and checks REST parity", async () => {
    const { secret, token } = await mint(h.a, ALL_SCOPES);
    for (const [b, s] of [
      [init(), 200], [{ jsonrpc: "2.0", method: "notifications/initialized" }, 202], [msg("tools/list"), 200],
      [tool("list_contacts"), 200], [tool("whoami"), 200],
      [tool("propose_contact_upsert", { idempotencyKey: randomUUID(), email: `u-${randomUUID().slice(0, 6)}@haldenrowe.example` }), 200],
      [tool("get_contact", { contactId: randomUUID() }), 200], [tool("no_such_tool"), 200], [[msg("tools/list")], 400],
    ] as const) expect((await rpc(h.app, secret, b)).status).toBe(s);
    const usage = await usageOfToken(h, h.a, token.id);
    expect([usage.tokenId, usage.hours.length, usage.hours[0]!.hour, usage.totals]).toEqual([
      token.id, 1, new Date(Math.floor(clockMs / 3_600_000) * 3_600_000).toISOString(),
      { requests: 9, reads: 2, proposals: 1, refusals: 3 },
    ]);
    const eTok = await mint(h.a, ["contacts:read"]), staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    const uPath = `${TOKENS}/${eTok.token.id}/usage`;
    expect([(await call(h.app, "GET", uPath, { token: staff.token })).status,
      (await call(h.app, "GET", uPath, { token: h.b.token })).status, (await call(h.app, "GET", uPath)).status]).toEqual([403, 404, 401]);
    expect(await usageOfToken(h, h.a, eTok.token.id))
      .toMatchObject({ hours: [], totals: { requests: 0, reads: 0, proposals: 0, refusals: 0 } });

    const rep: unknown[] = [];
    const failDb = interceptDb(h.database.db, (tx, sql, p) =>
      /automation_token_usage/.test(sql) ? Promise.reject(new Error("usage store down")) : tx.query(sql as never, p as never));
    const okRes = await rpc(appOnDatabase(failDb, { clock, onError: (e) => rep.push(e) }), eTok.secret, tool("get_business"));
    expect([okRes.status, rep.map((e) => (e as Error).message)]).toEqual([200, ["usage store down"]]);

    const lTok = await mint(h.a, ["business:read"]), lRep: unknown[] = [];
    const lApp = appOnDatabase(patientDb(), { clock, usageWriteTimeoutMs: 200, requestTimeoutMs: 600_000, onError: (e) => lRep.push(e) });
    const holder = await h.database.pool.connect(); await holder.query("BEGIN");
    try {
      const hr = new Date(Math.floor(clockMs / 3_600_000) * 3_600_000).toISOString();
      await holder.query("INSERT INTO automation_token_usage (tenant_id,token_id,hour,requests) VALUES ($1,$2,$3,1)",
        [h.a.tenantId, lTok.token.id, hr]);
      expect([(await rpc(lApp, lTok.secret, tool("get_business"))).status, lRep.length]).toEqual([200, 1]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect(await usageRows(lTok.token.id)).toBe(0);

    const errTok = await mint(h.a, ["contacts:read"]);
    expect((await (await rpc(h.app, errTok.secret, msg("tools/call", {}))).json()).error.code).toBe(-32603);
    expect((await (await rpc(h.app, errTok.secret, tool("no_such_tool"))).json()).error.code).toBe(-32601);
    const downDb = interceptDb(h.database.db, (tx, sql, p) =>
      /FROM crm_contacts/i.test(sql) ? Promise.reject(new DatabaseUnavailable("connect")) : tx.query(sql as never, p as never));
    expect((await rpc(appOnDatabase(downDb, { clock }), errTok.secret, tool("list_contacts"))).status).toBe(503);
    expect((await usageOfToken(h, h.a, errTok.token.id)).totals).toEqual({ requests: 3, reads: 0, proposals: 0, refusals: 2 });
    expect((await revoke(h.a, errTok.token.id)).status).toBe(200);
    expect((await rpc(h.app, errTok.secret, tool("list_contacts"))).status).toBe(401);
    expect((await usageOfToken(h, h.a, errTok.token.id)).totals).toEqual({ requests: 3, reads: 0, proposals: 0, refusals: 2 });

    const pTok = await mint(h.a, ["business:read"]);
    await h.database.pool.query(
      `INSERT INTO automation_token_usage (tenant_id,token_id,hour,requests)
       SELECT $1, $2, date_trunc('hour', $3::timestamptz) - interval '90 days' - n * interval '1 hour', 1 FROM generate_series(0, 4) n`,
      [h.a.tenantId, pTok.token.id, NOW]);
    const old = () => qCount(
      "SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1 AND hour < $2::timestamptz - interval '60 days'",
      [pTok.token.id, NOW]);
    expect(await old()).toBe(5);
    expect((await rpc(appOnDatabase(h.database.db, { clock }), pTok.secret, tool("get_business"))).status).toBe(200);
    await waitUntil(async () => (await old()) === 0, "old usage rows pruned");
    expect(await usageRows(pTok.token.id)).toBe(1);

    const rest = (s: string) => ({ Authorization: `Bearer ${s}` });
    const rt = await mint(h.a, ["contacts:propose"]), key = randomUUID();
    const input = { displayName: "Both Halden", email: `both-${randomUUID().slice(0, 6)}@haldenrowe.example` };
    const r1 = await call(h.app, "POST", "/integrations/activepieces/v1/proposals",
      { headers: rest(rt.secret), key, body: { action: "contact.upsert", input } });
    expect(r1.status).toBe(201);
    const id = proposalRecordSchema.parse(r1.body).id;
    const mcp = await rpc(h.app, rt.secret, tool("propose_contact_upsert", { idempotencyKey: key, ...input }));
    expect([mcp.status, proposalRecordSchema.parse(await rawContent(mcp)).id]).toEqual([200, id]);
    const sum = (await h.database.pool.query<{ summary: string }>("SELECT summary FROM approvals WHERE id=$1", [id])).rows[0]!.summary;
    expect(sum).toMatch(/^Automation token \(.+\) proposes to /);
    expect((await revoke(h.a, rt.token.id)).status).toBe(200);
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
    const { secret, token } = await mint(h.a, [scope]), held = holding(pattern, undefined, patientDb());
    const app = appOnDatabase(held.db, { clock, requestTimeoutMs: 600_000 }), pending = rpc(app, secret, payload);
    await held.atStatement; let revoked = false;
    const revoking = revoke(h.a, token.id, patientApp()).then((r) => { revoked = true; return r; });
    await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "revoke to wait");
    await new Promise((r) => setTimeout(r, 300)); expect(revoked).toBe(false); held.release();
    const reply = await pending; expect([reply.status, (await revoking).status]).toEqual([200, 200]);
    await check(reply, app, secret);
  }

  it("handles disconnect, outage, deadline, already-aborted, lock-wait disconnect and lock-wait expiry (K8)", async () => {
    const { secret } = await mint(h.a, ["contacts:read"]);
    const held = holding(/FROM crm_contacts/i, undefined, patientDb()), gone = new AbortController();
    const pend = appOnDatabase(held.db, { clock, requestTimeoutMs: 600_000 }).fetch(new Request(MCP_URL, {
      method: "POST", headers: mcpHeaders(secret), body: JSON.stringify(tool("list_contacts")), signal: gone.signal,
    }));
    await held.atStatement; gone.abort(); held.release();
    const disc = await pend;
    expect([disc.status, apiErrorBodySchema.parse(await disc.json()).error.code]).toEqual([503, "Unavailable"]);
    await waitUntil(async () => held.outcomes.length > 0, "held statement ended");
    expect(held.outcomes).toEqual(["Database unavailable (aborted)"]);

    const midDb = holding(/never/, (sql) => (/FROM crm_contacts/i.test(sql) ? new DatabaseUnavailable("connect") : undefined)).db;
    const mid = await rpc(appOnDatabase(midDb, { clock }), secret, tool("list_contacts"));
    expect([mid.status, mid.headers.get("retry-after")]).toEqual([503, "1"]);
    const allDb = holding(/never/, () => new DatabaseUnavailable("connect")).db;
    const all = await rpc(appOnDatabase(allDb, { clock }), secret, tool("list_contacts"));
    expect([all.status, apiErrorBodySchema.parse(await all.json()).error.code]).toEqual([503, "Unavailable"]);

    const dh = holding(/FROM crm_contacts/i), dlApp = appOnDatabase(dh.db, { clock, requestTimeoutMs: 30_000 });
    expect((await answeredAtDeadline(async () => rpc(dlApp, secret, tool("list_contacts")), dh.atStatement, 30_000)).status).toBe(503);
    dh.release(); await waitUntil(async () => dh.outcomes.length > 0, "deadline ended");
    expect(dh.outcomes).toEqual(["Database unavailable (aborted)"]);

    const seen = recording(), ab = new AbortController(); ab.abort();
    const abRes = await Promise.resolve(appOnDatabase(seen.db, { clock }).fetch(new Request(MCP_URL, {
      method: "POST", headers: mcpHeaders(secret), body: JSON.stringify(tool("list_contacts")), signal: ab.signal,
    }))).catch(() => null);
    if (abRes) expect(abRes.status).toBe(503);
    expect(seen.sqls.filter((s) => /crm_contacts/i.test(s))).toEqual([]);

    const pTok = await mint(h.a, ["contacts:propose"]);
    const approvals = () => qCount("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1", [h.a.tenantId]);
    const beforeApp = await approvals(), lock1 = await holdTokenRow(pTok.token.id);
    try {
      const c2 = new AbortController();
      const body = JSON.stringify(tool("propose_contact_upsert",
        { idempotencyKey: randomUUID(), email: `gone-${randomUUID().slice(0, 6)}@haldenrowe.example` }));
      const lp = Promise.resolve(patientApp().fetch(new Request(MCP_URL, {
        method: "POST", headers: mcpHeaders(pTok.secret), signal: c2.signal, body,
      }))).then((r) => r.status, () => 0);
      await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "proposal lock wait");
      c2.abort(); expect([0, 503]).toContain(await lp); await lock1.release();
      await waitUntil(async () => (await lockWaiters("automation_tokens")) === 0, "lock wait cleared");
      await waitUntil(async () => h.database.runtimePool.totalCount === h.database.runtimePool.idleCount, "pool idle");
      const idleTx = "SELECT count(*) AS n FROM pg_stat_activity "
        + "WHERE datname=current_database() AND usename='zs_runtime' AND state LIKE 'idle in transaction%'";
      expect(await qCount(idleTx, [])).toBe(0);
    } finally { await lock1.release(); }
    expect(await approvals()).toBe(beforeApp);

    const k8 = await mint(h.a, ["contacts:read"], { expiresInDays: 1 }), k8Seen = recording(patientDb());
    const lock2 = await holdTokenRow(k8.token.id);
    try {
      const lp = rpc(appOnDatabase(k8Seen.db, { clock, requestTimeoutMs: 600_000 }), k8.secret, tool("list_contacts"));
      await waitUntil(async () => (await lockWaiters("automation_tokens")) > 0, "read lock wait");
      clockMs += 25 * 3_600_000; await lock2.release();
      const r = await lp; expect([r.status, r.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    } finally { clockMs = Date.parse(NOW); await lock2.release(); }
    expect([k8Seen.sqls.filter((s) => /FROM crm_contacts/i.test(s)), await usageRows(k8.token.id)]).toEqual([[], 0]);
  }, DATABASE_TEST_MS);

  it("lets in-flight read finish and in-flight proposal commit before revoke blocks next calls", async () => {
    const seeded = await seedContact(h.a, "Inflight");
    await runRevokeRace("contacts:read", /FROM crm_contacts/i, tool("list_contacts", { search: seeded.email }),
      async (reply, app, secret) => {
        expect((await rawContent(reply)).items.map((i: { id: string }) => i.id)).toEqual([seeded.contactId]);
        expect((await rpc(app, secret, tool("list_contacts"))).status).toBe(401);
      });
    const payload = tool("propose_contact_upsert", {
      idempotencyKey: randomUUID(), email: `race-${randomUUID().slice(0, 6)}@haldenrowe.example`,
    });
    await runRevokeRace("contacts:propose", /INSERT INTO approvals/i, payload, async (reply, app, secret) => {
      expect(proposalRecordSchema.parse(await rawContent(reply)).standing).toBe("pending");
      expect((await rpc(app, secret, payload)).status).toBe(401);
      expect((await rpc(app, secret, tool("propose_contact_upsert",
        { idempotencyKey: randomUUID(), email: "new@haldenrowe.example" }))).status).toBe(401);
    });
  }, DATABASE_TEST_MS);
});
