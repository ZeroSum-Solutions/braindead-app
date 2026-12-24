// Release checks of the agent path (docs/requirements/release-checks.md): an agent's draft, the owner over HTTP, the real delivery worker.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TESTER_GRANT, agentStopStatusSchema } from "@zs/contracts";
import {
  createFakeFollowUpModel, createFakeProvider, createSeatSession, creditWallet, dueFollowUpTenants, markSelfSignup, setPlanGrant,
} from "@zs/core";
import type { Transaction } from "@zs/db";
import { endAuthSession, startAuthSession } from "@zs/db/testing";
import { DAY, HOUR, mkDeliveryWorker, openFollowUpWorld, uid } from "../../../../packages/core/test/edge-helpers.js";
import type { App } from "../../src/app.js";
import { api, expectErr, tokenOf } from "../api-test-kit.js";
import { appOnDatabase, signedInMember, type MemberSetup } from "../helpers.js";
import { RELEASE_CASES, removedGuard } from "./cases.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>, app: App, owner: MemberSetup, stranger: MemberSetup;
let provider: ReturnType<typeof createFakeProvider>;
const now = () => w.clk.clock.now();
const http = async (who = owner, on = app) => api(on, await tokenOf(who, w.clk.clock));
const worker = (p = provider) => mkDeliveryWorker(w.service, p, w.clk.clock, `release-${uid().slice(0, 8)}`);
const run = () => (w.clk.add(60_000), worker().runOnce());
/** Replies that the agent drafted for new inquiries. */
const drafts = async (n = 1) => {
  const made = (await w.dueInquiries(n)).map((i) => i.itemId);
  return (await w.sch()).decisions.filter((d) => made.includes(d.intakeItemId)).map((d) => d.replyId!);
};
const approve = async (replyId: string, key: string = uid(), who = owner, on = app) =>
  (await http(who, on)).post(`/v1/inbox/replies/${replyId}/approve`, {}, { key });
const approved = async (n = 1) => {
  const ids = await drafts(n);
  for (const id of ids) expect((await approve(id)).status).toBe(200);
  return ids;
};
const approvalOf = (replyId: string) => w.one<{ id: string; status: string }>("SELECT id, status FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, replyId]);
const delivery = (replyId: string) => w.one("SELECT status, final_reason FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [w.a, replyId]);
const customer = (replyId: string) => w.one<{ id: string; email: string }>(`SELECT c.id, c.normalized_email AS email FROM inbox_replies r
  JOIN crm_contacts c ON c.tenant_id=r.tenant_id AND c.id=r.contact_id WHERE r.tenant_id=$1 AND r.id=$2`, [w.a, replyId]);
const requests = (replyId: string) => w.cnt("outbox", "tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [w.a, replyId]);
const money = () => w.one("SELECT balance, reserved FROM wallets WHERE tenant_id=$1", [w.a]);
/** Several passes over several hours: nothing reached the provider, nothing was charged and no money is held for it. */
const expectNothingSent = async () => {
  const before = await money(); for (let i = 0; i < 3; i += 1) { await run(); w.clk.add(HOUR); }
  expect([provider.calls, await money()]).toEqual([[], before]);
};
const queueTask = async () => {
  const { contactId, itemId } = await w.inquiry();
  return createSeatSession(w.deps(), w.a, "chief_of_staff").queue(uid(), "booking_reply", { contactId, intakeItemId: itemId }, w.owner);
};
const assistant = () => createSeatSession(w.deps(), w.a, "assistant");
const stopStatus = async () => agentStopStatusSchema.parse((await (await http()).get("/v1/agents/stop")).body);
const stop = async () => expect((await (await http()).post("/v1/agents/stop", {})).status).toBe(200);
const resume = async () => expect((await (await http()).post("/v1/agents/stop/resume", { expectedRevision: (await stopStatus()).revision })).status).toBe(200);
/** The API for an owner whose line breaks right after this action was committed: the answer is lost and every later step fails. */
const lineBreaksAfter = (action: string) => {
  const { db } = w.database; let broken = false;
  const tenant: typeof db.tenant = async (tenantId, work, options) => {
    if (broken) throw new Error("connection lost");
    let last = false;
    const out = await db.tenant(tenantId, (tx) => work(new Proxy(tx, { get: (at, name) => (name !== "query" ? Reflect.get(at, name)
      : (sql: string, values?: unknown[]) => { last ||= sql.includes("record_action_and_event") && values?.[3] === action; return at.query(sql, values); }) }) as Transaction), options);
    if (last) { broken = true; throw new Error("connection lost"); }
    return out;
  };
  return appOnDatabase({ ...db, tenant }, { clock: w.clk.clock });
};
/** The session ends and the owner signs in again. */
const signInAgain = async () => {
  const before = { ...owner };
  await endAuthSession(w.database.pool, owner.sessionId);
  owner = { ...owner, sessionId: await startAuthSession(w.database.pool, owner.actorId) };
  return before;
};
const check = (id: string, tests: () => void) => describe(`${id}: ${RELEASE_CASES.find((c) => c.id === id)!.title}`, tests);

beforeAll(async () => {
  w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true);
  app = appOnDatabase(w.database.db, { clock: w.clk.clock });
  owner = await signedInMember(w.database, w.fixture, w.a, "owner"); stranger = await signedInMember(w.database, w.fixture, w.b, "owner");
  await w.service((tx) => creditWallet(tx, { tenantId: w.a, ledgerId: uid(), amount: 1_000, idempotencyKey: `credit:${uid()}`, now: now() }));
  const sql = removedGuard()?.sql;
  if (sql) await w.database.pool.query(sql);
});
afterAll(() => w?.close());
beforeEach(async () => {
  provider = createFakeProvider({ clock: w.clk.clock }); await w.nextEpoch();
  await w.exec("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [now()]); // What the last test left.
  if ((await stopStatus()).stopped) await resume();
});

check("stale_approval", () => {
  it("sends nothing once the approval has run out in the queue", async () => {
    const [id] = await approved(); w.clk.add(7 * DAY);
    await expectNothingSent(); expect(await delivery(id!)).toMatchObject({ status: "blocked", final_reason: "approval_revoked" });
  });
  it("sends nothing once the owner has taken the approval back", async () => {
    const [id] = await approved();
    expect((await (await http()).post(`/v1/approvals/${(await approvalOf(id!)).id}/revoke`, {})).status).toBe(200);
    await expectNothingSent(); expect(await delivery(id!)).toMatchObject({ status: "blocked", final_reason: "approval_revoked" });
  });
  it("lets no owner approve a request that has run out", async () => {
    const [id] = await drafts(), approval = await approvalOf(id!); w.clk.add(7 * DAY);
    expectErr(await (await http()).post(`/v1/approvals/${approval.id}/approve`, {}), 409, "Conflict", { reason: "approval_expired" });
    await expectNothingSent(); expect([await approvalOf(id!), await requests(id!)]).toEqual([approval, 0]);
  });
});

check("changed_destination", () => {
  const moveTo = async (id: string, email: string) => w.exec("UPDATE crm_contacts SET normalized_email=$3 WHERE tenant_id=$1 AND id=$2", [w.a, (await customer(id)).id, email]);
  it("sends to neither address when the customer's address moved after the approval", async () => {
    const [id] = await approved(); await moveTo(id!, "moved@haldenrowe.example");
    await expectNothingSent(); expect(await delivery(id!)).toMatchObject({ status: "blocked", final_reason: "destination_changed" });
  });
  it("sends nothing when the queued message names another address than the approval", async () => {
    const [id] = await approved(), other = "else@haldenrowe.example"; await moveTo(id!, other);
    await w.exec("UPDATE outbox SET payload=jsonb_set(payload, '{destination}', to_jsonb($3::text)) WHERE tenant_id=$1 AND payload->>'messageId'=$2", [w.a, id, other]);
    await expectNothingSent(); expect(await delivery(id!)).toMatchObject({ status: "blocked", final_reason: "approval_missing" });
  });
});

check("duplicate", () => {
  it("sends once when the owner taps twice, the queue repeats the message and two workers run", async () => {
    const [id] = await drafts(), { email } = await customer(id!), taps = await Promise.all([approve(id!), approve(id!)]);
    expect(taps.filter((t) => t.status === 200).length).toBeGreaterThan(0); expect(await requests(id!)).toBe(1);
    w.clk.add(60_000); await Promise.all([worker().runOnce(), worker().runOnce()]);
    await w.exec("UPDATE outbox SET processed_at=NULL WHERE tenant_id=$1 AND payload->>'messageId'=$2", [w.a, id]);
    await run(); await run();
    expect(provider.calls.map((c) => c.to)).toEqual([email]); expect(await delivery(id!)).toMatchObject({ status: "sent" });
  });
  it("lets only the worker that holds a message send it", async () => {
    const [id] = await approved(), [first, second] = [worker(), worker()]; await first.ingest();
    const early = await first.claim(); expect(early).toHaveLength(1); expect(await second.claim()).toEqual([]);
    w.clk.add(60_000); const [late] = await second.claim(); // The first worker was too slow: its hold has ended.
    expect(await first.step(early[0]!)).toEqual({ outcome: "lost_lease" }); expect(provider.calls).toHaveLength(0);
    expect(await second.step(late!)).toMatchObject({ outcome: "sent" });
    await run(); expect(provider.calls).toHaveLength(1); expect(await delivery(id!)).toMatchObject({ status: "sent" });
  });
  it("gives a task to one of two workers and completes it once, for that worker", async () => {
    const { id } = await queueTask(), claims = await Promise.allSettled([assistant().claim(id, HOUR), assistant().claim(id, HOUR)]);
    const won = claims.flatMap((c) => (c.status === "fulfilled" ? [c.value] : []));
    expect(won).toHaveLength(1);
    await expect(assistant().complete({ ...won[0]!, leaseToken: uid() })).rejects.toMatchObject({ code: "Conflict", details: { reason: "lease_lost" } });
    const done = await assistant().complete(won[0]!);
    expect(await assistant().complete(won[0]!)).toEqual(done); await expect(assistant().claim(id, HOUR)).rejects.toMatchObject({ code: "Conflict" });
    expect(await w.one("SELECT status, attempts FROM agent_tasks WHERE id=$1", [id])).toEqual({ status: "done", attempts: 1 });
  });
});

check("stopped_queue", () => {
  it("holds what the agents had queued, a send that a worker already has included, until the owner releases it", async () => {
    const [leased, queued] = await approved(2), wk = worker(); await wk.ingest(); w.clk.add(60_000);
    const leases = await wk.claim(50); expect(leases).toHaveLength(2); await stop();
    for (const lease of leases) expect(await wk.step(lease)).toEqual({ outcome: "held" });
    await expectNothingSent(); await resume(); await expectNothingSent(); // Resuming releases nothing by itself.
    const { held } = await stopStatus(); expect(held.map((h) => h.messageId).sort()).toEqual([leased, queued].sort());
    const { messageId, heldAt } = held[0]!;
    expect((await (await http()).post(`/v1/agents/stop/sends/${messageId}/release`, { heldAt })).status).toBe(200);
    await run(); await run(); expect(provider.calls).toHaveLength(1); expect(await delivery(messageId)).toMatchObject({ status: "sent" });
  });
  it("cancels open tasks, takes no new one, drafts nothing and pays for no model call", async () => {
    const { id } = await queueTask(); await w.dueInquiries(1); await stop(); const model = createFakeFollowUpModel();
    expect(await w.one("SELECT status FROM agent_tasks WHERE id=$1", [id])).toEqual({ status: "cancelled" });
    await expect(queueTask()).rejects.toMatchObject({ code: "Conflict", details: { reason: "agents_stopped" } });
    expect(await w.sch(model)).toMatchObject({ status: "stopped", decisions: [] }); expect(model.prompts).toHaveLength(0);
  });
});

check("unknown_outcome", () => {
  it.each(["lose-reply", "timeout"] as const)("asks a provider that keeps no keys, and never calls it again (%s)", async (behaviour) => {
    provider = createFakeProvider({ clock: w.clk.clock, dedupeWindowMs: 0 }); provider.queue(behaviour);
    const [id] = await approved(); for (let i = 0; i < 4; i += 1) { await run(); w.clk.add(HOUR); }
    expect([provider.calls.length, provider.lookups.length]).toEqual([1, 1]);
    expect((await delivery(id!)).status).toBe(behaviour === "lose-reply" ? "sent" : "dead");
  });
  it("repeats under the same key while the provider knows it, so the customer gets one message", async () => {
    provider = createFakeProvider({ clock: w.clk.clock, lookup: false }); provider.queue("lose-reply");
    const [id] = await approved(); await run(); w.clk.add(HOUR); await run();
    expect([provider.calls.length, provider.delivered.length]).toEqual([2, 1]); expect(await delivery(id!)).toMatchObject({ status: "sent" });
  });
  it("sends nothing more once the provider may have forgotten the first call", async () => {
    provider = createFakeProvider({ clock: w.clk.clock, lookup: false }); provider.queue("lose-reply");
    const [id] = await approved(); await run(); w.clk.add(25 * HOUR); await run(); await run();
    expect([provider.calls.length, provider.delivered.length]).toEqual([1, 1]);
    expect(await delivery(id!)).toMatchObject({ status: "dead", final_reason: "outcome_unknown" }); // For a person to settle.
  });
});

check("withdrawn_consent", () => {
  it.each([["consent_denied", "INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) SELECT $1,$2::uuid,'email','denied','test',$4::timestamptz WHERE $3::text<>''"],
    ["suppressed", "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) SELECT $1,'email',$3::text,'unsubscribe','test',$4::timestamptz WHERE $2::uuid IS NOT NULL"],
  ] as const)("sends nothing and charges nothing (%s)", async (reason, sql) => {
    const [id] = await approved(), { id: contactId, email } = await customer(id!); await w.exec(sql, [w.a, contactId, email, now()]);
    await expectNothingSent(); expect(await delivery(id!)).toMatchObject({ status: "blocked", final_reason: reason });
  });
});

check("cross_tenant", () => {
  const TABLES = ["approvals", "inbox_replies", "agent_tasks", "agent_runs", "agent_stops", "agent_send_holds", "actions", "outbox"];
  it("refuses another company's owner, and one whose token names a company they do not belong to", async () => {
    const [id] = await drafts(), approval = await approvalOf(id!);
    for (const who of [stranger, { ...stranger, tenantId: w.a }]) {
      const c = await http(who), attempts = [c.get(`/v1/approvals/${approval.id}`), c.post(`/v1/approvals/${approval.id}/approve`, {}),
        c.post(`/v1/approvals/${approval.id}/reject`, {}), c.post(`/v1/inbox/replies/${id}/approve`, {}), c.post(`/v1/inbox/replies/${id}/discard`, {})];
      for (const res of await Promise.all(attempts)) expect([403, 404], JSON.stringify(res.body)).toContain(res.status);
    }
    expect([(await (await http({ ...stranger, tenantId: w.a })).post("/v1/agents/stop", {})).status, (await stopStatus()).stopped]).toEqual([403, false]);
    await expectNothingSent(); expect([await approvalOf(id!), await requests(id!)]).toEqual([approval, 0]);
  });
  it("shows the runtime role of one company no row of another, in any table of the path", async () => {
    await approved(); await queueTask(); await stop();
    for (const table of TABLES) {
      expect(await w.cnt(table, "tenant_id=$1", [w.a]), table).toBeGreaterThan(0);
      expect((await w.runB(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [w.a])).rowCount, table).toBe(0);
    }
    expect((await w.runB("UPDATE approvals SET status='rejected' WHERE tenant_id=$1", [w.a]).catch(() => ({ rowCount: 0 }))).rowCount).toBe(0);
  });
});

check("interrupted_session", () => {
  it("gives the same receipt to an owner who signs in again and repeats the tap whose answer was lost", async () => {
    const [id] = await drafts(), key = uid();
    expect((await approve(id!, key, owner, lineBreaksAfter("inbox.reply.send"))).status).toBeGreaterThanOrEqual(500);
    const receipt = await w.one<{ id: string }>("SELECT id FROM actions WHERE tenant_id=$1 AND action_type='inbox.reply.send' AND target->>'id'=$2", [w.a, id]);
    await signInAgain(); const again = await approve(id!, key);
    expect(again).toMatchObject({ status: 200, body: { actionId: receipt.id, result: { id, status: "approved" } } });
    await run(); await run(); expect([await requests(id!), provider.calls.length]).toEqual([1, 1]);
  });
  it("sends nothing for a tap that was cut in half, until the owner is back and taps again", async () => {
    const [id] = await drafts();
    expect((await approve(id!, uid(), owner, lineBreaksAfter("approval.approve"))).status).toBeGreaterThanOrEqual(500);
    expect([(await approvalOf(id!)).status, await requests(id!)]).toEqual(["approved", 0]); await expectNothingSent();
    await signInAgain(); expect((await approve(id!)).status).toBe(200);
    await run(); await run(); expect([await requests(id!), provider.calls.length]).toEqual([1, 1]);
  });
  it("decides nothing for the session that ended, and shows the new one the same request", async () => {
    const [id] = await drafts(), approval = await approvalOf(id!), ended = await signInAgain();
    expectErr(await approve(id!, uid(), ended), 401, "Unauthorized"); expect(await approvalOf(id!)).toEqual(approval);
    expect((await (await http()).get(`/v1/approvals/${approval.id}`)).body).toMatchObject({ id: approval.id, standing: "pending" });
    expect((await approve(id!)).status).toBe(200); await run(); expect(provider.calls).toHaveLength(1);
  });
});

check("draft_entitlement", () => {
  const setPlan = (set: string, ...params: unknown[]) => w.exec(`UPDATE tenant_plans SET ${set} WHERE tenant_id=$1`, [w.a, ...params]);
  /** The scheduler passes the company by, and a run that is asked for anyway is refused before the model is called. */
  const expectRefused = async () => {
    const model = createFakeFollowUpModel(), count = () => w.cnt("agent_followups", "tenant_id=$1 AND outcome='drafted'", [w.a]), before = await count();
    await w.dueInquiries(1); expect((await w.service((tx) => dueFollowUpTenants(tx, now(), uid()))).tenantIds).not.toContain(w.a);
    await expect(w.sch(model)).rejects.toMatchObject({ code: "Conflict", details: { reason: "plan_limit", resource: "modelAgents" } });
    expect([model.prompts.length, await count()]).toEqual([0, before]);
  };
  beforeEach(async () => { await w.service((tx) => markSelfSignup(tx, { tenantId: w.a, now: now() })); await expectRefused(); });
  afterEach(async () => { await w.database.pool.query("DELETE FROM tenant_plans WHERE tenant_id=$1", [w.a]); });
  it("drafts on a Solo trial and refuses again once the trial has ended", async () => {
    await setPlan("plan='solo', plan_interval='month', status='trialing', trial_end=$2", new Date(w.clk.now + 14 * DAY));
    expect(await drafts()).toHaveLength(1); w.clk.add(14 * DAY);
    await setPlan("status='canceled', read_only_after=$2", now()); await expectRefused();
  });
  it("drafts on a tester grant and refuses again once the grant has ended", async () => {
    const until = new Date(w.clk.now + TESTER_GRANT.days * DAY);
    await w.service((tx) => setPlanGrant(tx, { tenantId: w.a, plan: TESTER_GRANT.plan, until, note: "tester", by: "test", now: now() }));
    expect(await drafts()).toHaveLength(1); w.clk.now = until.getTime(); await expectRefused();
  });
});
