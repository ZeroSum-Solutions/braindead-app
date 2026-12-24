import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as S from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, endAuthSession, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import {
  createHs256Verifier, createLocalStubSessionCheck, createSession, generateSealKeyPair, parseSealPublicKey, sealRefreshToken,
} from "@zs/core";
import { createMcpServer, type AccessTokenSource } from "../src/server.js";
import { signedInMember, signToken } from "./auth.js";

const NOW = "2026-10-19T08:00:00.000Z", SECRET = ["mcp", "test", "secret", "x".repeat(32)].join("-");
const clock = { now: () => new Date(NOW) }, at = (hm: string, day = "2026-10-19") => `${day}T${hm}:00.000Z`;
const T = { r: randomUUID(), p: randomUUID(), s: [randomUUID(), randomUUID()] as const };
type Args = Record<string, unknown>;
type Parse<R> = { parse(v: unknown): R };

let db: TestDatabase, fx: TwoTenantFixture, TA: string, TB: string, ownerId: string, c: Client, o: Client;
const mem = (tid: string, role: "owner" | "staff" | null = "owner", now = clock.now(), ttl = 3600) =>
  signedInMember(db, fx, tid, role, SECRET, now, ttl);
const q = <R extends Record<string, unknown> = Record<string, unknown>>(sql: string, p: unknown[] = []) =>
  fx.service((tx) => tx.query<R>(sql, p));
const actionsOf = (tid: string, aid: string) =>
  q<{ action_type: string }>("SELECT action_type FROM actions WHERE tenant_id=$1 AND actor_id=$2 ORDER BY action_type", [tid, aid])
    .then((r) => r.rows.map((x) => x.action_type));
async function serve(accessToken: AccessTokenSource, opt: { at?: { now(): Date }; outreach?: { tenants: readonly string[] } } = {}) {
  const clk = opt.at ?? clock;
  const server = createMcpServer({
    db: db.db, clock: clk, generateId: randomUUID, verifier: createHs256Verifier(SECRET, { clock: clk }),
    sessionCheck: createLocalStubSessionCheck(db.db, clk), accessToken, ...(opt.outreach ? { outreach: opt.outreach } : {}),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair(), cli = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(st), cli.connect(ct)]);
  return cli;
}
const connect = async (tid: string, role: "owner" | "staff" | null = "owner") => serve((await mem(tid, role)).token);
const use = async <R>(cli: Client, fn: (t: Client) => Promise<R>) => { try { return await fn(cli); } finally { await cli.close(); } };
const k = (idempotencyKey: string, a: Args = {}): Args => ({ idempotencyKey, ...a });
async function call(t: Client, name: string, args: Args = {}) {
  const raw = await t.callTool({ name, arguments: args }) as CallToolResult;
  const value = JSON.parse(raw.content[0]?.type === "text" ? raw.content[0].text : "null") as unknown;
  expect(raw.structuredContent).toEqual(value);
  return { isError: raw.isError === true, value };
}
async function ok<R = unknown>(t: Client, name: string, args: Args = {}, schema?: Parse<R>): Promise<R> {
  const r = await call(t, name, args);
  expect(r.isError, JSON.stringify(r.value)).toBe(false);
  return (schema ? schema.parse(r.value) : r.value) as R;
}
async function err(t: Client, name: string, args: Args = {}) {
  const r = await call(t, name, args);
  expect(r.isError).toBe(true);
  return S.apiErrorBodySchema.parse(r.value).error;
}
const ecode = async (t: Client, name: string, args: Args = {}) => (await err(t, name, args)).code;
const list = async (t: Client, name: string, args: Args = {}) => ((await ok(t, name, args)) as { items: unknown[] }).items;
const book = (key: string, hm: string) => k(key, { resourceId: T.r, startsAt: at(hm) });

beforeAll(async () => {
  db = await createTestDatabase();
  fx = await createTwoTenantFixture(db);
  TA = fx.a.tenantId; TB = fx.b.tenantId;
  await fx.service(async (tx) => {
    await tx.query("INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes," +
      "slot_step_minutes,buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) " +
      "VALUES ($1,$2,'Showroom','UTC',$3::jsonb,'[]'::jsonb,60,60,0,0,0,20160)",
    [TA, T.r, JSON.stringify([{ weekday: 1, windows: [{ startMinute: 540, endMinute: 1020 }] }])]);
    await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", [TA, T.p]);
    await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) " +
      "VALUES ($1,$2,$3,'New',0,'open'),($1,$4,$3,'Won',1,'won')", [TA, T.s[0], T.p, T.s[1]]);
  });
  const owner = await mem(TA, "owner");
  ownerId = owner.actorId;
  [c, o] = await Promise.all([serve(owner.token), connect(TB)]);
});
afterAll(async () => { await Promise.all([c?.close(), o?.close()]); await db?.close(); });

describe("MCP tools over an in-memory transport", () => {
  let cid = "", did = "";

  it("lists every tool and omits owner-only and decision tools (G-11)", async () => {
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "archive_stage", "cancel_booking", "create_booking", "create_deal", "create_stage", "discard_reply", "draft_reply",
      "find_slots", "get_approval", "get_contact", "get_followup_agent", "get_followup_run", "get_thread", "home_results",
      "list_approvals", "list_bookings", "list_contacts", "list_deals", "list_followup_runs", "list_pipelines", "list_resources",
      "list_sources", "list_threads", "move_deal_stage", "observe_source", "rename_stage", "reorder_stages", "request_approval",
      "restore_stage", "set_booking_outcome", "set_deal_details", "stop_followup_agent", "upsert_contact",
    ]);
    expect(names.filter((n) => /resume|settings|run_followup|approve|reject|revoke/.test(n))).toEqual([]);
  });

  it("upsert_contact, create_deal, move_deal_stage, bookings, lists, and SQL read filters", async () => {
    const c1 = (await ok(c, "upsert_contact", k("c-1", { displayName: "Maren", email: "maren@example.com" }),
      S.createOrFindContactOutputSchema)).result;
    const c2 = (await ok(c, "upsert_contact", k("c-2", { email: "MAREN@example.com" }), S.createOrFindContactOutputSchema)).result;
    expect(c1.created).toBe(true);
    expect(c2).toMatchObject({ created: false, contact: { id: c1.contact.id } });
    cid = c1.contact.id;
    did = (await ok(c, "create_deal", k("d-1", { contactId: cid, pipelineId: T.p, stageId: T.s[0], title: "Ring" }),
      S.createDealOutputSchema)).result.id;
    const mv = (key: string, stageId: string, rev: number) => k(key, { dealId: did, pipelineId: T.p, stageId, expectedRevision: rev });
    expect((await ok(c, "move_deal_stage", mv("m-1", T.s[1], 1), S.moveDealStageOutputSchema)).result)
      .toMatchObject({ stageId: T.s[1], revision: 2 });
    expect(await err(c, "move_deal_stage", mv("m-2", T.s[0], 1)))
      .toMatchObject({ code: "Conflict", details: { reason: "stale_revision" } });
    const slots = await ok(c, "find_slots", { resourceId: T.r, from: at("09:00"), to: at("12:00") }, S.slotsResponseSchema);
    expect(slots.slots.map((s) => s.startsAt)).toEqual([at("09:00"), at("10:00"), at("11:00")]);
    const b1 = await ok(c, "create_booking", book("b-1", "09:00"), S.createBookingOutputSchema);
    expect([b1.result.status, await ok(c, "create_booking", book("b-1", "09:00"))]).toEqual(["confirmed", b1]);
    expect(await ecode(c, "create_booking", book("b-2", "09:00"))).toBe("Conflict");
    expect([(await ok(c, "list_contacts", { limit: 10 }, S.contactPageSchema)).items.map((i) => i.id),
      (await ok(c, "list_deals", {}, S.dealPageSchema)).items.map((i) => i.id),
      (await ok(c, "list_bookings", {}, S.bookingPageSchema)).items.length]).toEqual([[cid], [did], 1]);
    const stages = [{ id: T.s[0], name: "New", position: 0, outcome: "open" }, { id: T.s[1], name: "Won", position: 1, outcome: "won" }];
    expect((await list(c, "list_pipelines")).map((i) => S.pipelineSummarySchema.parse(i)))
      .toEqual([{ id: T.p, name: "Sales", stages, archivedStages: [] }]);
    expect((await list(c, "list_resources")).map((i) => S.resourceSummarySchema.parse(i)))
      .toEqual([{ id: T.r, name: "Showroom", timeZone: "UTC", slotLengthMinutes: 60 }]);
    for (const tool of ["list_contacts", "list_deals", "list_bookings", "list_pipelines", "list_resources"]) {
      expect(await list(o, tool)).toEqual([]);
    }
    expect(await ok(c, "get_contact", { contactId: cid }, S.contactRecordSchema)).toMatchObject({ id: cid, displayName: "Maren" });
    expect(await ecode(o, "get_contact", { contactId: cid })).toBe("NotFound");
    const srch = (a: Args) => ok(c, "list_contacts", a, S.contactPageSchema).then((p) => p.items.map((i) => i.id));
    expect([await srch({ search: "AREN" }), await srch({ search: "nobody" }), await srch({ ids: cid, sort: "name" })])
      .toEqual([[cid], [], [cid]]);
    expect((await ok(c, "list_deals", { contactId: cid }, S.dealPageSchema)).items).toEqual([{ id: did, tenantId: TA, contactId: cid,
      pipelineId: T.p, stageId: T.s[1], title: "Ring", revision: 2, createdAt: NOW, updatedAt: NOW,
      value: null, leadSource: null, wonAt: NOW }]);
    const cnt = (from: string, to: string) => ok(c, "list_bookings", { from, to }, S.bookingPageSchema).then((p) => p.items.length);
    expect([await cnt(at("09:30"), at("09:31")), await cnt(at("10:00"), at("00:00", "2026-10-20"))]).toEqual([1, 0]);
  });

  it("request_approval, observe_source, tenant isolation, input schema guards, and unknown tool (A-7)", async () => {
    const staff = await mem(TA, "staff");
    await use(await serve(staff.token), async (mcp) => {
      const bid = randomUUID();
      const action = { actionType: "booking.create", target: { type: "booking", id: bid },
        payload: { bookingId: bid, resourceId: T.r, startsAt: at("13:00") } };
      const args = k("ap-1", { action, summary: "Book the showroom at 13:00" });
      const req = await ok(mcp, "request_approval", args, S.approvalOutputSchema), ap = req.result;
      expect(ap).toMatchObject({ tenantId: TA, actionType: "booking.create", target: { tenantId: TA, ...action.target },
        payload: action.payload, summary: args.summary, status: "pending", standing: "pending",
        requestedBy: staff.actorId, decidedBy: null, executedActionId: null, expiresAt: "2026-10-26T08:00:00.000Z" });
      expect(await ok(mcp, "request_approval", args)).toEqual(req);
      expect((await ok(c, "list_bookings", { from: at("13:00"), to: at("14:00") }, S.bookingPageSchema)).items).toEqual([]);
      expect((await ok(mcp, "list_approvals", { status: "pending" }, S.approvalPageSchema)).items.map((i) => i.id)).toEqual([ap.id]);
      expect((await ok(c, "list_approvals", {}, S.approvalPageSchema)).items.map((i) => i.id)).toContain(ap.id);
      expect(await ok(mcp, "get_approval", { approvalId: ap.id }, S.approvalViewSchema))
        .toEqual({ ...ap, contact: null, requester: { kind: "person", memberId: expect.any(String), role: "staff", email: expect.stringContaining("@") } });
      expect([(await ok(o, "list_approvals", {}, S.approvalPageSchema)).items,
        await ecode(o, "get_approval", { approvalId: ap.id }), await actionsOf(TA, staff.actorId),
        await ecode(mcp, "upsert_contact", k(`approval:${ap.id}`, { displayName: "Ada" }))])
        .toEqual([[], "NotFound", ["approval.request"], "ValidationFailed"]);
    });
    const { record, applied } = (await ok(c, "observe_source", k("src-1", { subject: { type: "contact", id: cid },
      source: "website", sourceRef: "form/contact", observedAt: at("07:00"), freshForMinutes: 120 }), S.observeSourceOutputSchema)).result;
    expect(applied).toBe(true);
    expect(record).toMatchObject({ tenantId: TA, subject: { type: "contact", id: cid }, source: "website",
      sourceRef: "form/contact", observedAt: at("07:00"), freshUntil: at("09:00"), fresh: true, revision: 1 });
    const srcQ = { subjectType: "contact", subjectId: cid };
    expect([(await ok(c, "list_sources", srcQ, S.sourceListSchema)).items, await ecode(o, "list_sources", srcQ)])
      .toEqual([[record], "NotFound"]);
    expect(await ecode(o, "move_deal_stage", k("x-1", { dealId: did, pipelineId: T.p, stageId: T.s[0], expectedRevision: 2 })))
      .toBe("Forbidden");
    await use(await connect(TA, null), async (stranger) => {
      for (const [n, a] of [["list_contacts", {}], ["upsert_contact", k("s-1", { email: "s@example.com" })]] as const) {
        expect(await ecode(stranger, n, a)).toBe("Forbidden");
      }
    });
    const inj = await err(c, "upsert_contact", k("t-1", { email: "x@example.com", tenantId: TB }));
    expect([inj.code, JSON.stringify(inj.details).includes("tenantId"),
      (await ok(o, "list_contacts", {}, S.contactPageSchema)).items]).toEqual(["ValidationFailed", true, []]);
    const tool = (await c.listTools()).tools.find((x) => x.name === "upsert_contact");
    expect([tool?.inputSchema.required?.includes("idempotencyKey"), "email" in (tool?.inputSchema.properties ?? {})]).toEqual([true, true]);
    expect(tool?.inputSchema).toMatchObject({ additionalProperties: false });
    await expect(c.callTool({ name: "drop_tables", arguments: {} })).rejects.toThrow(/-32602.*drop_tables not found/);
  });

  it.each([
    ["upsert_contact", k("v-1", { email: "bad" }), "email"], ["upsert_contact", { email: "x@example.com" }, "idempotencyKey"],
    ["create_booking", k("v-2", { resourceId: "not-a-uuid", start: "soon" }), "resourceId"], ["list_contacts", { limit: "many" }, "limit"],
    ["list_pipelines", { extra: true }, "extra"],
    ["request_approval", k("v-3", { summary: "x", action: { actionType: "booking.create" } }), "target"],
    ["observe_source", k("v-4", { subject: { type: "contact", id: randomUUID() }, source: "Not A Name" }), "source"],
    ["list_sources", { subjectType: "planet", subjectId: randomUUID() }, "subjectType"],
  ])("normalizes malformed %s arguments into ValidationFailed", async (name, args, field) => {
    const e = await err(c, name, args);
    expect([e.code, JSON.stringify(e.details).includes(field)]).toEqual(["ValidationFailed", true]);
  });

  it("set_deal_details, pipeline stage CRUD, draft_reply/approve/discard, and home_results (A-6)", async () => {
    const value = { amountMinor: 480_000, currency: "USD" };
    const dd = (key: string, rev: number, v: unknown, ls: unknown) =>
      k(key, { dealId: did, expectedRevision: rev, value: v, leadSource: ls });
    expect((await ok(c, "set_deal_details", dd("dd-1", 2, value, "referral"), S.setDealDetailsOutputSchema)).result)
      .toMatchObject({ id: did, revision: 3, value, leadSource: "referral", wonAt: NOW });
    expect(await err(c, "set_deal_details", dd("dd-2", 2, null, null)))
      .toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 3 } });
    expect(await ecode(o, "set_deal_details", dd("dd-3", 3, null, null))).toBe("Forbidden");
    const pid = randomUUID(), first = randomUUID();
    await q("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Lessons')", [TA, pid]);
    await q("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,'Enquiry',0)", [TA, first, pid]);
    const st = (n: string, a: Args) => ok(c, n, a, S.stageOutputSchema).then((r) => r.result);
    const created = await st("create_stage", k("st-1", { pipelineId: pid, name: "Trial lesson" }));
    const trial = created.stages[1]!.id;
    expect([created.stages.map((s) => s.name),
      (await st("rename_stage", k("st-2", { stageId: trial, name: "Trial" }))).stages[1]!.name,
      (await st("reorder_stages", k("st-3", { pipelineId: pid, stageIds: [trial, first] }))).stages.map((s) => s.name),
      (await st("archive_stage", k("st-4", { stageId: first }))).archivedStages.map((s) => s.name),
      (await st("restore_stage", k("st-5", { stageId: first }))).stages.map((s) => s.name),
      await ecode(o, "archive_stage", k("st-6", { stageId: first }))])
      .toEqual([["Enquiry", "Trial lesson"], "Trial", ["Trial", "Enquiry"], ["Enquiry"], ["Trial", "Enquiry"], "Forbidden"]);
    const reply = (await ok(c, "draft_reply", k("r-1", { contactId: cid, subject: "Your ring", body: "Your ring is ready." }),
      S.replyOutputSchema)).result;
    expect(reply).toMatchObject({ contactId: cid, subject: "Your ring", body: "Your ring is ready.", status: "draft" });
    expect((await ok(c, "list_threads", {}, S.threadPageSchema)).items).toEqual([{
      id: `c_${cid}`, kind: "customer", contactId: cid, intakeItemId: null, name: "Maren", email: "maren@example.com",
      preview: "Your ring is ready.", lastActivityAt: NOW, needsReply: false, needsReview: false, drafts: 1,
    }]);
    expect((await ok(c, "get_thread", { threadId: `c_${cid}` }, S.threadDetailSchema)).entries)
      .toEqual([{ type: "reply", at: NOW, reply }]);
    const pending = (await ok(c, "list_approvals", { status: "pending" }, S.approvalPageSchema)).items
      .filter((a) => a.actionType === "inbox.reply.send");
    expect(pending).toEqual([expect.objectContaining({ target: { tenantId: TA, type: "inbox_reply", id: reply.id },
      payload: { replyId: reply.id, destination: "maren@example.com" } })]);
    const owner = createSession({ db: db.db, clock, generateId: randomUUID }, { tenantId: TA, actorId: ownerId });
    expect((await owner.approveReply(reply.id, {}, "ra-1")).result).toMatchObject({ id: reply.id, status: "approved", approvedAt: NOW });
    expect(await err(c, "discard_reply", k("rd-1", { replyId: reply.id })))
      .toMatchObject({ code: "Conflict", details: { reason: "not_draft", status: "approved" } });
    const ev = await q<{ payload: unknown }>("SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type=$2",
      [TA, S.MESSAGE_SEND_REQUESTED]);
    expect(ev.rows).toEqual([{ payload: { messageId: reply.id, contactId: cid, channel: "email", purpose: "transactional",
      subject: "Your ring", body: "Your ring is ready.", destination: "maren@example.com" } }]);
    const r2 = (await ok(c, "draft_reply", k("r-2", { contactId: cid, body: "Never mind." }), S.replyOutputSchema)).result;
    const r3 = (await ok(c, "draft_reply", k("r-3", { contactId: cid, body: "Hello again." }), S.replyOutputSchema)).result;
    expect([r2.subject, (await ok(c, "discard_reply", k("rd-2", { replyId: r2.id }), S.replyOutputSchema)).result.status,
      (await ok(o, "list_threads", {}, S.threadPageSchema)).items, await ecode(o, "get_thread", { threadId: `c_${cid}` }),
      await ecode(o, "draft_reply", k("x-r", { contactId: cid, body: "Hi" })),
      await ecode(o, "discard_reply", k("x-discard", { replyId: r3.id })), await ecode(c, "get_thread", { threadId: "nope" })])
      .toEqual(["Message from Tenant A", "discarded", [], "NotFound", "Forbidden", "Forbidden", "ValidationFailed"]);
    const src = (s: string, w: number) => ({ source: s, thisWeek: w, lastWeek: 0 });
    expect(await ok(c, "home_results", { zone: "UTC" }, S.homeResultsSchema)).toEqual({
      zone: "UTC", weekStart: "monday", thisWeek: { from: at("00:00"), to: at("00:00", "2026-10-26") },
      lastWeek: { from: at("00:00", "2026-10-12"), to: at("08:00", "2026-10-12") },
      leads: { thisWeek: 1, lastWeek: 0, bySource: [src("website", 0), src("manual", 1)] },
      bookings: { thisWeek: 1, lastWeek: 0, bySource: [src("website", 0), src("owner", 1)] }, wonDeals: { thisWeek: 1, lastWeek: 0 },
      revenue: [{ currency: "USD", thisWeek: 480_000, lastWeek: 0, bySource: [src("referral", 480_000)] }],
    });
    expect(await ecode(c, "home_results", { weekStart: "friday" })).toBe("ValidationFailed");
  });
});

describe("authorization on every tool call, like the HTTP API", () => {
  it("refuses calls after sign-out, removal, expiry, bad/forged token, and reads dynamic token source", async () => {
    const out = await mem(TA, "owner");
    await use(await serve(out.token), async (mcp) => {
      await ok(mcp, "list_contacts");
      await endAuthSession(db.pool, out.sessionId);
      expect([await ecode(mcp, "list_contacts"), await ecode(mcp, "upsert_contact", k("out-1", { email: "out@example.com" }))])
        .toEqual(["Unauthorized", "Unauthorized"]);
    });
    const rm = await mem(TA, "staff");
    await use(await serve(rm.token), async (mcp) => {
      await ok(mcp, "list_resources");
      await q("DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2", [TA, rm.memberId]);
      expect([await ecode(mcp, "list_resources"), await ecode(mcp, "create_booking", book("rm-1", "15:00"))])
        .toEqual(["Forbidden", "Forbidden"]);
    });
    let now = Date.parse(NOW);
    const clk = { now: () => new Date(now) }, m = await mem(TA, "owner", clk.now(), 600);
    await use(await serve(m.token, { at: clk }), async (mcp) => {
      await ok(mcp, "list_pipelines");
      now += 599_000;
      await ok(mcp, "list_pipelines");
      now += 2_000;
      expect(await ecode(mcp, "list_pipelines")).toBe("Unauthorized");
    });
    let cur = m.token;
    await use(await serve(() => cur), async (mcp) => {
      await ok(mcp, "list_contacts");
      cur = "not-a-token";
      expect(await ecode(mcp, "list_contacts")).toBe("Unauthorized");
      cur = await signToken(m, SECRET, clock.now(), 1800);
      await ok(mcp, "list_contacts");
    });
    const forged = await signToken(m, "forged-".padEnd(32, "x"), clock.now());
    for (const tok of [forged, "", "Bearer x", `${m.token.split(".").slice(0, 2).join(".")}.`]) {
      await use(await serve(tok), async (mcp) => expect([await ecode(mcp, "list_contacts"),
        await ecode(mcp, "upsert_contact", k("f-1", { email: "f@example.com" }))]).toEqual(["Unauthorized", "Unauthorized"]));
    }
    await use(await serve("garbage"), async (mcp) => expect(await ecode(mcp, "upsert_contact", { email: "bad" })).toBe("Unauthorized"));
  });

  it("checks staff actor, own-proposal revoke (A-8), follow-up kill, non-member, and forged tenant claim", async () => {
    const staff = await mem(TA, "staff");
    await use(await serve(staff.token), async (mcp) => {
      expect((await ok(mcp, "create_booking", book("staff-b-1", "14:00"), S.createBookingOutputSchema)).result.status).toBe("confirmed");
      const contact = (await ok(mcp, "upsert_contact", k("staff-c-1", { displayName: "Tobias", email: "tobias@example.com" }),
        S.createOrFindContactOutputSchema)).result.contact;
      expect(await actionsOf(TA, staff.actorId)).toEqual(["booking.create", "crm.contact.create-or-find"]);
      const reply = (await ok(mcp, "draft_reply", k("staff-r-1", { contactId: contact.id, body: "We have your bands ready." }),
        S.replyOutputSchema)).result;
      expect(reply.draftedBy.userId).toBe(staff.actorId);
      await ok(mcp, "list_threads");
      expect((await ok(mcp, "list_approvals", { status: "pending" }, S.approvalPageSchema)).items.filter((a) => a.target.id === reply.id))
        .toEqual([expect.objectContaining({ requestedBy: staff.actorId })]);
      expect(await ecode(mcp, "home_results")).toBe("Forbidden");
      await ok(mcp, "discard_reply", k("staff-rd-1", { replyId: reply.id }));
      expect((await ok(mcp, "list_approvals", {}, S.approvalPageSchema)).items.find((a) => a.target.id === reply.id))
        .toMatchObject({ status: "revoked" });
      expect(await ok(mcp, "get_followup_agent", {}, S.followUpStatusSchema)).toMatchObject({ killed: null, canDraft: false });
      const stopped = await ok(mcp, "stop_followup_agent", k("staff-kill-1", { note: "Pause" }), S.followUpStatusOutputSchema);
      expect(stopped.result).toMatchObject({ killed: { by: staff.actorId, note: "Pause" }, canDraft: false });
      expect([(await ok(mcp, "list_followup_runs", {}, S.followUpRunPageSchema)).items,
        await ecode(mcp, "get_followup_run", { runId: randomUUID() }),
        await ecode(mcp, "stop_followup_agent", k("agent:start:x"))]).toEqual([[], "NotFound", "ValidationFailed"]);
    });
    expect((await ok(o, "get_followup_agent", {}, S.followUpStatusSchema)).killed).toBeNull();
    await use(await connect(TA, null), async (mcp) => expect(await ecode(mcp, "create_booking", book("nm-1", "16:00"))).toBe("Forbidden"));
    const mb = await mem(TB, "owner");
    await use(await serve(mb.token), async (mcp) => {
      expect([await ecode(mcp, "create_booking", book("xb-1", "16:00")),
        await list(mcp, "list_bookings"), await list(mcp, "list_resources")]).toEqual(["Forbidden", [], []]);
      const claimsA = await signToken({ ...mb, tenantId: TA }, SECRET, clock.now());
      await use(await serve(claimsA), async (forged) => expect(await ecode(forged, "list_contacts")).toBe("Forbidden"));
    });
    expect((await ok(c, "find_slots", { resourceId: T.r, from: at("16:00"), to: at("17:00") }, S.slotsResponseSchema))
      .slots.map((s) => s.startsAt)).toEqual([at("16:00")]);
  });
});

describe("outreach tools (OS-22) and trailing booking mutations", () => {
  const seal = parseSealPublicKey(generateSealKeyPair().publicKey);
  let allowed: Client, staff: Client, outsider: Client, bare: Client, mailboxId: string, campaignId = "";
  const camp = () => k(`oc-${randomUUID()}`, { name: "MCP campaign", window: { start: "08:00", end: "10:30" },
    steps: [{ subject: "Idea for {{company}}", body: "Hi {{first_name}}, a quick idea.", delayBusinessDays: 0 }],
    dailyCapPerMailbox: 5, mailboxIds: [mailboxId] });

  beforeAll(async () => {
    mailboxId = randomUUID();
    const addr = JSON.stringify({ line1: "1 Market St", city: "San Francisco", region: "CA", postalCode: "94105", country: "US" });
    await q("UPDATE business_profiles SET time_zone='America/Los_Angeles', legal_name='Zero Sum Solutions LLC', " +
      "postal_address=$2::jsonb WHERE tenant_id=$1", [TA, addr]);
    await q("INSERT INTO outreach_mailboxes (tenant_id,id,email,display_name,status,sealed_refresh_token,granted_scopes,daily_limit," +
      "created_at,updated_at) VALUES ($1,$2,'owner-a@zerosum-solutions.com','Sam Sender','active',$3,'{}',20,now(),now())",
    [TA, mailboxId, sealRefreshToken(seal, { tenantId: TA, connectionId: mailboxId }, "fake-refresh")]);
    const [ow, st, out] = await Promise.all([mem(TA, "owner"), mem(TA, "staff"), mem(TB, "owner")]);
    const outreach = { tenants: [TA] };
    [allowed, staff, outsider, bare] = await Promise.all([
      serve(ow.token, { outreach }), serve(st.token, { outreach }), serve(out.token, { outreach }), serve(ow.token),
    ]);
  });
  afterAll(() => Promise.all([allowed?.close(), staff?.close(), outsider?.close(), bare?.close()]));

  it("gates outreach tools by allowlist, covers lifecycle, and rejects missing key/staff/foreign tenant", async () => {
    expect((await bare.listTools()).tools.map((t) => t.name).filter((n) => /outreach/.test(n))).toEqual([]);
    const names = (await allowed.listTools()).tools.map((t) => t.name).filter((n) => /outreach/.test(n)).sort();
    expect([names, names.filter((n) => /approve|reject|revoke|send/.test(n))]).toEqual([[
      "create_outreach_campaign", "get_outreach_campaign", "import_outreach_prospects", "list_outreach_campaigns",
      "pause_outreach_campaign", "request_outreach_activation", "stop_outreach_prospect",
    ], []]);
    const created = await ok<{ result: { id: string; status: string } }>(allowed, "create_outreach_campaign", camp());
    campaignId = created.result.id;
    expect(created.result.status).toBe("draft");
    expect(await ok(allowed, "import_outreach_prospects", k("oi-1", { campaignId, prospects: [
      { email: "pat@acme.example", firstName: "Pat", company: "Acme", opener: "Read your note on boilers." },
      { email: "bad", firstName: "X", company: "Y" },
    ] }))).toMatchObject({ result: { imported: 1, rejected: [{ index: 1, reason: "invalid_email" }] } });
    const asked = await ok<{ approvalId: unknown }>(allowed, "request_outreach_activation", k("oa-1", { campaignId }));
    expect(typeof asked.approvalId).toBe("string");
    expect(await ok(allowed, "get_outreach_campaign", { campaignId }))
      .toMatchObject({ campaign: { id: campaignId, status: "draft" }, prospectCounts: { pending: 1 } });
    expect(((await list(allowed, "list_outreach_campaigns")) as { id: string }[]).map((i) => i.id)).toContain(campaignId);
    expect(await ok(allowed, "pause_outreach_campaign", k("op-1", { campaignId })))
      .toMatchObject({ result: { id: campaignId, status: "draft" } });
    const fresh = (await ok<{ result: { id: string } }>(allowed, "create_outreach_campaign", camp())).result.id;
    await ok(allowed, "import_outreach_prospects", k("oi-2", { campaignId: fresh,
      prospects: [{ email: "lee@globex.example", firstName: "Lee", company: "Globex" }] }));
    const rows = (await q<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2", [TA, fresh])).rows;
    expect(await ok(allowed, "stop_outreach_prospect", k("os-1", { prospectId: rows[0]!.id })))
      .toMatchObject({ result: { status: "stopped" } });
    const { idempotencyKey: _, ...noKey } = camp();
    expect([(await call(allowed, "create_outreach_campaign", noKey)).isError,
      await ecode(staff, "list_outreach_campaigns"), await ecode(outsider, "get_outreach_campaign", { campaignId }),
      (await call(outsider, "pause_outreach_campaign", k("op-x", { campaignId }))).isError])
      .toEqual([true, "Forbidden", "NotFound", true]);
  });

  // Last: creates bookings after home_results above counted this week.
  it("cancel_booking and set_booking_outcome replay idempotently and enforce guards", async () => {
    const b = (await ok(c, "create_booking", book("cx-1", "12:00"), S.createBookingOutputSchema)).result;
    const cx = k("cx-2", { bookingId: b.id, reason: "Customer called" });
    const cx1 = await ok(c, "cancel_booking", cx, S.cancelBookingOutputSchema);
    expect(cx1.result).toMatchObject({ booking: { id: b.id, status: "cancelled" }, reason: "Customer called",
      customerNotice: "no_customer" });
    expect(await ok(c, "cancel_booking", cx)).toEqual(cx1);
    const b2 = (await ok(c, "create_booking", book("cx-3", "12:00"), S.createBookingOutputSchema)).result;
    expect(b2.status).toBe("confirmed");
    await ok(c, "cancel_booking", k("cx-6", { bookingId: b2.id }));
    expect([await ecode(c, "cancel_booking", k("cx-4", { bookingId: randomUUID() })),
      (await call(c, "cancel_booking", k("cx-5", { bookingId: b.id, reason: "x".repeat(501) }))).isError]).toEqual(["NotFound", true]);
    const ins = async (starts: string, ends: string) => {
      const id = randomUUID();
      await q("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at," +
        "buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,'confirmed',$6)",
      [TA, id, T.r, starts, ends, NOW]);
      return id;
    };
    const id = await ins(at("09:00", "2026-09-14"), at("10:00", "2026-09-14"));
    const oc = (key: string, bookingId: string, outcome: string) => k(key, { bookingId, outcome });
    const o1 = await ok(c, "set_booking_outcome", oc("oc-1", id, "completed"), S.setBookingOutcomeOutputSchema);
    expect(o1.result).toMatchObject({ booking: { id, status: "confirmed" }, outcome: "completed", outcomeAt: NOW, changed: true });
    expect(await ok(c, "set_booking_outcome", oc("oc-1", id, "completed"))).toEqual(o1);
    expect((await ok(c, "set_booking_outcome", oc("oc-2", id, "no_show"), S.setBookingOutcomeOutputSchema)).result)
      .toMatchObject({ outcome: "no_show", changed: true });
    expect((await ok(c, "set_booking_outcome", oc("oc-3", id, "no_show"), S.setBookingOutcomeOutputSchema)).result)
      .toMatchObject({ changed: false });
    const listArgs = { from: at("00:00", "2026-09-14"), to: at("00:00", "2026-09-15") };
    expect((await ok(c, "list_bookings", listArgs, S.bookingPageSchema)).items.find((i) => i.id === id))
      .toMatchObject({ outcome: "no_show" });
    const fut = await ins(at("09:00", "2026-12-07"), at("10:00", "2026-12-07"));
    expect(await err(c, "set_booking_outcome", oc("oc-4", fut, "completed")))
      .toMatchObject({ code: "Conflict", details: { reason: "booking_not_started" } });
    await q("DELETE FROM bookings WHERE tenant_id=$1 AND id=$2", [TA, fut]);
    expect([await ecode(o, "set_booking_outcome", oc("oc-5", id, "completed")),
      await ecode(c, "set_booking_outcome", oc("oc-6", randomUUID(), "completed")),
      (await call(c, "set_booking_outcome", oc("oc-7", id, "unknown"))).isError]).toEqual(["NotFound", "NotFound", true]);
  });
});
