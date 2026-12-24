// The tenant stop (agents.md G-28, delivery.md D-12) under the runtime role, with the real delivery worker and a fake provider.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TenantDenied } from "@zs/contracts";
import {
  createFakeFollowUpModel, createFakeProvider, createSeatSession, creditWallet, dueFollowUpTenants, mapError, type FakeBehaviour,
} from "../src/index.js";
import { DAY, HOUR, eq, expectAll, expectErr, holdLock, match, mkDeliveryWorker, openFollowUpWorld, rejection, uid } from "./edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>, provider: ReturnType<typeof createFakeProvider>, contactId: string, intakeItemId: string;
const worker = () => mkDeliveryWorker(w.service, provider, w.clk.clock, `stop-${uid().slice(0, 8)}`);
const run = async () => (w.clk.add(60_000), worker().runOnce());
const stop = (s = w.st()) => s.stopAgents({ note: "Something looks wrong" }, uid());
const resume = async () => w.o().resumeAgents({ expectedRevision: (await w.o().getAgentStop()).revision }, uid());
const seat = (s: "chief_of_staff" | "assistant") => createSeatSession(w.deps(), w.a, s);
const queueTask = () => seat("chief_of_staff").queue(uid(), "booking_reply", { contactId, intakeItemId }, w.owner);
const drafts = async (n: number) => {
  const made = (await w.dueInquiries(n)).map((i) => i.itemId);
  return (await w.sch()).decisions.filter((d) => made.includes(d.intakeItemId)).map((d) => d.replyId!);
};
/** An agent's draft that the owner approved: its send is in the outbox. */
const approved = async (n = 1) => {
  const ids = await drafts(n); w.clk.add(60_000);
  for (const id of ids) await w.o().approveReply(id, {}, uid());
  return ids;
};
const row = (id: string) => w.one("SELECT status, final_reason, outcome_unknown, attempts FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [w.a, id]);
const held = async () => (await w.o().getAgentStop()).held.map((h) => h.messageId).sort();
/** The hold as a screen that has just loaded shows it. */
const seen = async (id: string) => ({ heldAt: (await w.o().getAgentStop()).held.find((h) => h.messageId === id)?.heldAt ?? w.clk.clock.now().toISOString() });
const release = async (id: string, s = w.o()) => s.releaseHeldSend(id, await seen(id), uid());
const discard = async (id: string, s = w.st()) => s.discardHeldSend(id, await seen(id), uid());
const leaseOf = async (id: string) => {
  const wk = worker(); await wk.ingest(); w.clk.add(120_000); // Past any earlier lease.
  const d = await w.one<{ id: string }>("SELECT id FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [w.a, id]);
  return { wk, lease: (await wk.claim(50)).find((l) => l.deliveryId === d.id)! };
};
const LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-tenant-stop:' || $1, 0))";
/** Until `n` sessions of this test's own database wait for a lock. */
const blocked = async (n: number) => {
  for (let i = 0; i < 500; i += 1) {
    if (((await w.database.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount ?? 0) >= n) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("nothing waited");
};
const asTenant: Parameters<typeof holdLock>[0] = (work) => w.fixture.a.run(work);
const outcomes = async (calls: Promise<unknown>[]) => (await Promise.allSettled(calls)).map((r) =>
  r.status === "fulfilled" ? "ok" : (r.reason as { details: { reason: string } }).details.reason);

beforeAll(async () => {
  w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true);
  await w.service((tx) => creditWallet(tx, { tenantId: w.a, ledgerId: uid(), amount: 1_000, idempotencyKey: `credit:${uid()}`, now: w.clk.clock.now() }));
});
afterAll(() => w?.close());
beforeEach(async () => {
  if ((await w.o().getAgentStop()).stopped) await resume();
  for (const id of await held()) await discard(id);
  provider = createFakeProvider({ clock: w.clk.clock }); await run(); // Clears what the last test left.
  provider = createFakeProvider({ clock: w.clk.clock });
  await w.nextEpoch(); ({ contactId, itemId: intakeItemId } = await w.inquiry());
});

describe("what a stop reaches", () => {
  it("cancels open tasks and holds an agent's sends that are not out yet, a leased one included", async () => {
    const queued = await queueTask(), claimed = await seat("assistant").claim((await queueTask()).id, HOUR);
    const [asked] = await drafts(1), asking = await seat("assistant").claim((await queueTask()).id, HOUR);
    await seat("assistant").waitForApproval(asking, (await w.one<{ id: string }>("SELECT id FROM approvals WHERE target_id=$1", [asked])).id);
    const [leased, ...rest] = await approved(3), { wk, lease } = await leaseOf(leased!);
    const own = (await w.st().draftReply({ contactId, body: "We are open on Sunday." }, uid())).result.id;
    await w.o().approveReply(own, {}, uid());
    await match(stop().then((r) => r.result), { stopped: true, stoppedBy: w.staff, note: "Something looks wrong",
      cancelledTasks: 2, heldSends: 3, uncertainSends: 0 });
    await eq(wk.step(lease), { outcome: "held" });
    await match(row(leased!), { status: "pending", attempts: 0 });
    for (let i = 0; i < 3; i += 1) await run();
    expect((await run()).claimed).toBe(0); // A held message takes no worker's turn.
    // Only the person's own reply went out.
    expect(provider.calls).toHaveLength(1); await match(row(own), { status: "sent" });
    expect(await held()).toEqual([leased, ...rest].sort()); await match(row(leased!), { status: "pending", final_reason: null });
    await expectErr(seat("assistant").complete(claimed), "Conflict", "lease_lost");
    await eq(w.cnt("agent_tasks", "id = ANY($1::uuid[]) AND status='cancelled'", [[queued.id, claimed.task.id]]), 2);
    await match(w.one("SELECT status FROM agent_tasks WHERE id=$1", [asking.task.id]), { status: "waiting_approval" });
    await eq(w.cnt("wallet_reservations", "tenant_id=$1 AND status='held'", [w.a]), 0);
  });

  it("wins against a dispatch that asks after it, and loses to one that committed first", async () => {
    const [late, early] = await approved(2);
    const race = async (id: string, stopFirst: boolean) => {
      const { wk, lease } = await leaseOf(id), gate = await holdLock(w.service, LOCK, [w.a]);
      const first = stopFirst ? stop() : wk.step(lease); await blocked(1);
      const second = stopFirst ? wk.step(lease) : stop(); await blocked(2);
      gate.release(); await gate.done;
      return Promise.all([first, second]);
    };
    const [, step] = await race(late!, true);
    expect(step).toEqual({ outcome: "held" }); expect(provider.calls).toHaveLength(0);
    await resume(); await release(early!);
    const [sent] = await race(early!, false);
    expect(sent).toMatchObject({ outcome: "sent" }); expect(provider.calls).toHaveLength(1);
    await match(row(early!), { status: "sent" }); expect(await held()).toEqual([late]);
  });

  it("holds an agent's send that is being queued as the stop arrives", async () => {
    const [id] = await drafts(1), gate = await holdLock(w.service, "LOCK TABLE inbox_replies IN SHARE MODE", []);
    const approval = w.o().approveReply(id!, {}, uid()); await blocked(1); // Past its check, not yet committed.
    const stopping = stop(); await blocked(2); gate.release(); await gate.done;
    await match(approval.then((r) => r.result), { status: "approved" }); await match(stopping.then((r) => r.result), { heldSends: 1 });
    await run(); expect(provider.calls).toHaveLength(0);
  });

  it("starts no run that asks while a stop commits", async () => {
    await w.dueInquiries(1); const model = createFakeFollowUpModel(), runs = () => w.cnt("agent_runs", "tenant_id=$1", [w.a]), before = await runs();
    const gate = await holdLock(w.service, LOCK, [w.a]), stopping = stop(); await blocked(1); const late = w.sch(model); await blocked(2);
    expect(await runs()).toBe(before); gate.release(); await stopping; // Not started until the stop is decided.
    await match(late, { status: "stopped", stopReason: "tenant_killed", decisions: [] }); expect(model.prompts).toHaveLength(0);
  });

  it("pays for no model call that a run under way asks for after the stop", async () => {
    await w.dueInquiries(1); const model = createFakeFollowUpModel(), calls = () => w.cnt("agent_model_calls", "tenant_id=$1", [w.a]), before = await calls();
    const budget = await holdLock(w.service, "SELECT pg_advisory_xact_lock(hashtextextended('model-budget:' || $1::uuid::text, 0))", [w.a]);
    const late = w.sch(model); await blocked(1); await stop(); budget.release(); // The run has passed its own check.
    await match(late, { status: "stopped", stopReason: "tenant_killed", decisions: [] });
    expect([model.prompts.length, await calls()]).toEqual([0, before]);
  });

  it("lets a task that starts to wait for an approval take its turn before it holds the task, so it blocks no stop", async () => {
    const [draft] = await drafts(1), claim = await seat("assistant").claim((await queueTask()).id, HOUR);
    const { id } = await w.one<{ id: string }>("SELECT id FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, draft]);
    const gate = await holdLock(w.service, LOCK, [w.a]), waiting = seat("assistant").waitForApproval(claim, id); await blocked(1);
    const free = await w.runA("SELECT status FROM agent_tasks WHERE id=$1 FOR UPDATE NOWAIT", [claim.task.id]).catch((e: unknown) => e);
    gate.release(); expect(free).toMatchObject({ rows: [{ status: "claimed" }] }); await match(waiting, { status: "waiting_approval" });
  });

  it("lets a run that is under way draft nothing more", async () => {
    await w.dueInquiries(1); const model = createFakeFollowUpModel();
    await match(w.sch({ ...model, draft: async (...a) => { await stop(); return model.draft(...a); } }), { status: "stopped", stopReason: "tenant_killed", drafted: 0 });
    expect(model.prompts).toHaveLength(1);
  });

  const BLOCKED = { status: "blocked", final_reason: "agents_stopped" };
  it.each([["timeout", "held", BLOCKED], ["timeout", "discarded", BLOCKED], ["lose-reply", "held", { status: "sent", final_reason: null }]] as const)(
    "only looks up an attempt whose outcome is unknown (%s, %s), and never sends it again", async (behaviour, decision, end) => {
      const [id] = await approved(); provider.queue(behaviour satisfies FakeBehaviour);
      await run(); await match(row(id!), { status: "uncertain", outcome_unknown: true });
      await match(stop().then((r) => r.result), { heldSends: 1, uncertainSends: 1 });
      await match(w.o().getAgentStop(), { heldCount: 1, held: [{ messageId: id, uncertain: true }] });
      if (decision === "discarded") await discard(id!);
      await resume(); const refusal = await release(id!).catch((e: unknown) => e);
      expect(mapError(refusal).body.error.details).toEqual({ reason: decision === "held" ? "outcome_unknown" : "not_held" });
      w.clk.add(HOUR); await run(); await run();
      expect([provider.calls.length, provider.lookups.length]).toEqual([1, 1]);
      await match(row(id!), { ...end, outcome_unknown: false });
      await match(w.one("SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [w.a, id]), { status: end.status === "sent" ? "sent" : "failed" });
      await expectErr(release(id!), "Conflict", "not_held");
    });

  it("lets a call that is already out finish and records it", async () => {
    const [id] = await approved(), { wk, lease } = await leaseOf(id!);
    let go!: () => void, reached!: () => void;
    const hold = new Promise<void>((r) => { go = r; }), at = new Promise<void>((r) => { reached = r; });
    provider.queue({ hold, then: "accept", reached });
    const step = wk.step(lease); await at;
    await match(stop().then((r) => r.result), { heldSends: 1, uncertainSends: 1 }); go();
    await match(step, { outcome: "sent" }); expect(await held()).toEqual([]);
  });

  it("holds an agent's words in the copy made for a changed address too", async () => {
    const pair = await approved(2);
    for (const id of pair) await w.exec(`UPDATE crm_contacts SET normalized_email=$1::text || '@haldenrowe.example'
      WHERE id=(SELECT contact_id FROM inbox_replies WHERE id=$1::text::uuid)`, [id]);
    await run();
    const [queued, waiting] = await Promise.all(pair.map(async (id) => {
      await match(row(id), { final_reason: "destination_changed" });
      const e = await w.o().approveReply(id, {}, uid()).then(() => null, (x: { details: { reason: string; replyId: string } }) => x.details);
      expect(e).toMatchObject({ reason: "destination_changed" });
      return e!.replyId;
    }));
    await match(w.one("SELECT drafted_by FROM inbox_replies WHERE id=$1", [queued]), { drafted_by: w.owner });
    await w.o().approveReply(queued!, {}, uid()); // Queued before the stop: held. Not yet approved: refused.
    await match(stop().then((r) => r.result), { heldSends: 1 }); expect(await held()).toEqual([queued]);
    await expectErr(w.o().approveReply(waiting!, {}, uid()), "Conflict", "agents_stopped");
    await run(); expect(provider.calls).toHaveLength(0);
  });

  it("does not wait for a worker that is ingesting the message", async () => {
    const [id] = await approved(), ingest = await holdLock(w.service, "SELECT 1 FROM outbox WHERE tenant_id=$1 AND payload->>'messageId'=$2 FOR UPDATE", [w.a, id]);
    try { await match(stop().then((r) => r.result), { heldSends: 1 }); } finally { ingest.release(); await ingest.done; }
  });
});

describe("while stopped, and after", () => {
  it("queues no agent work and no agent's send until an owner resumes", async () => {
    const [draft] = await drafts(1), task = await queueTask();
    const first = (await stop()).result; await match(stop(w.o()).then((r) => r.result), { revision: first.revision, stoppedBy: w.staff, cancelledTasks: 0 });
    await expectAll([() => queueTask(), () => w.o().approveReply(draft!, {}, uid())], "Conflict", "agents_stopped");
    await match(w.one("SELECT status FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, draft]), { status: "pending" }); // Not spent.
    await expectErr(seat("assistant").claim(task.id, HOUR), "Conflict", "agents_stopped");
    const own = (await w.st().draftReply({ contactId, body: "I will call you myself." }, uid())).result.id;
    await w.o().approveReply(own, {}, uid()); await run(); await match(row(own), { status: "sent" });
    await w.dueInquiries(1); const model = createFakeFollowUpModel();
    await match(w.sch(model), { status: "stopped", stopReason: "tenant_killed", decisions: [] }); expect(model.prompts).toHaveLength(0);
    await match(w.o().getFollowUpStatus(), { canDraft: false, blockedBy: "tenant_killed", killed: null });
    const due = () => w.service((tx) => dueFollowUpTenants(tx, w.clk.clock.now(), uid()));
    expect((await due()).tenantIds).not.toContain(w.a);
    await expectAll([() => w.st().resumeAgents({ expectedRevision: first.revision }, uid()), () => release(uid(), w.st())], TenantDenied);
    await expectErr(w.o().resumeAgents({ expectedRevision: first.revision - 1 || first.revision + 1 }, uid()), "Conflict", "stale_revision");
    await resume(); await expectErr(resume(), "Conflict", "not_stopped");
    expect((await due()).tenantIds).toContain(w.a);
    await match(w.o().approveReply(draft!, {}, uid()).then((r) => r.result), { status: "approved" }); await match(queueTask(), { status: "queued" });
    await match(w.o().stopAgents({ note: "Again" }, uid()).then((r) => r.result), { stoppedBy: w.owner, note: "Again", stoppedAt: w.clk.clock.now().toISOString() });
  });

  it("saves no approval of an agent's draft while stopped, and one saved in the instant before sends nothing by itself", async () => {
    const [draft] = await drafts(1), approval = () => w.one<{ id: string; status: string }>("SELECT id, status FROM approvals WHERE tenant_id=$1 AND target_id=$2", [w.a, draft]);
    const { id } = await approval(); await stop();
    await expectAll([() => w.o().approveApproval(id, {}, uid()), () => w.o().approveReply(draft!, {}, uid())], "Conflict", "agents_stopped");
    await match(approval(), { status: "pending" }); await resume();
    // The approval has passed its check and is not committed; the stop waits for it, then comes before the send.
    const gate = await holdLock(w.service, "LOCK TABLE approvals IN SHARE MODE", []), late = rejection(w.o().approveApproval(id, {}, uid())); await blocked(1);
    const stopping = stop(); await blocked(2); gate.release(); await match(stopping.then((r) => r.result), { heldSends: 0 });
    expect(mapError(await late).body.error.details).toEqual({ reason: "agents_stopped" }); await match(approval(), { status: "approved" });
    await resume(); await run(); expect(provider.calls).toHaveLength(0);
    await w.o().approveReply(draft!, {}, uid()); await run(); await match(row(draft!), { status: "sent" });
  });

  it("moves no request to a changed address while stopped, and refuses a moved one too", async () => {
    const [draft] = await drafts(1), requests = () => w.rows<{ id: string; status: string }>("SELECT id, status FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY requested_at, id", [w.a, draft]);
    const [first] = await requests(), approve = (id: string) => w.o().approveApproval(id, {}, uid());
    await w.exec("UPDATE crm_contacts SET normalized_email=$3 WHERE tenant_id=$1 AND id=(SELECT contact_id FROM inbox_replies WHERE tenant_id=$1 AND id=$2)", [w.a, draft, `${uid()}@haldenrowe.example`]);
    await stop(); await expectErr(approve(first!.id), "Conflict", "agents_stopped"); await eq(requests(), [first]);
    await resume(); w.clk.add(1); const moved = (await rejection(approve(first!.id))).details as { reason: string; approvalId: string };
    expect(moved.reason).toBe("destination_changed"); expect(await requests()).toMatchObject([{ status: "revoked" }, { id: moved.approvalId, status: "pending" }]);
    await stop(); await expectErr(approve(moved.approvalId), "Conflict", "agents_stopped");
    await resume(); await approve(moved.approvalId); await run(); await match(row(draft!), { status: "sent" }); expect(provider.calls).toHaveLength(1);
  });

  it("decides each resume and each held send once, whoever asks at the same time", async () => {
    const [id] = await approved(), { revision } = (await stop()).result;
    let gate = await holdLock(w.service, LOCK, [w.a]);
    const resumes = [1, 2].map(() => w.o().resumeAgents({ expectedRevision: revision }, uid())); await blocked(2); gate.release();
    expect((await outcomes(resumes)).sort()).toEqual(["ok", "stale_revision"]);
    gate = await holdLock(asTenant, "SELECT 1 FROM agent_send_holds WHERE message_id=$1 FOR UPDATE", [id]);
    const both = [release(id!), discard(id!)]; await blocked(2); gate.release();
    expect((await outcomes(both)).sort()).toEqual(["not_held", "ok"]);
  });

  it("lists what is held, newest first, with the full count", async () => {
    const [old] = await approved(); await stop(); await resume();
    const [fresh] = await approved(); await stop();
    await match(w.o().getAgentStop(), { heldCount: 2, held: [{ messageId: fresh }, { messageId: old }] });
  });

  it("releases nothing by itself: each held send needs its own fresh decision", async () => {
    const [a, b, c] = await approved(3); await stop();
    await expectErr(release(a!), "Conflict", "agents_stopped");
    await match(discard(c!).then((r) => r.result), { messageId: c, decision: "discarded" });
    await stop(); expect(await held()).toEqual([a, b].sort()); // Stopping again brings no discarded message back.
    await resume(); await run(); expect(provider.calls).toHaveLength(0); expect(await held()).toEqual([a, b].sort());
    await expect(release(a!, w.st())).rejects.toBeInstanceOf(TenantDenied);
    await release(a!); await expectErr(release(a!), "Conflict", "not_held");
    await stop(); await run(); expect(provider.calls).toHaveLength(0); // A new stop takes back a release that has not been used.
    expect(await held()).toEqual([a, b].sort());
    await resume(); await release(a!); await run(); await run();
    expect(provider.calls).toHaveLength(1);
    await match(row(a!), { status: "sent" }); await match(row(b!), { status: "pending" });
    await match(row(c!), { status: "blocked", final_reason: "agents_stopped" });
    // A release is no approval: every check of D-6 runs again.
    await w.exec("UPDATE crm_contacts SET normalized_email='someone-new@haldenrowe.example' WHERE tenant_id=$1 AND id=(SELECT contact_id FROM inbox_replies WHERE tenant_id=$1 AND id=$2)", [w.a, b]);
    await release(b!); await run(); await match(row(b!), { status: "blocked", final_reason: "destination_changed" });
  });

  it("decides only the hold that was on the screen, not a newer one of the same message made in the same instant", async () => {
    const [id] = await approved(); await stop(); await resume(); const old = await seen(id!);
    await release(id!); await stop(); const fresh = await seen(id!); expect(fresh).not.toEqual(old);
    await expectErr(w.st().discardHeldSend(id!, old, uid()), "Conflict", "hold_changed");
    await resume(); await expectErr(w.o().releaseHeldSend(id!, old, uid()), "Conflict", "hold_changed");
    await run(); expect(provider.calls).toHaveLength(0); expect(await held()).toEqual([id]);
    await w.o().releaseHeldSend(id!, fresh, uid()); await run(); await match(row(id!), { status: "sent" });
  });

  it("sends a released message however long it was held, also after an attempt that surely failed", async () => {
    const [id] = await approved(); provider.queue("fail"); await run();
    await match(row(id!), { status: "pending", outcome_unknown: false });
    await match(stop().then((r) => r.result), { heldSends: 1, uncertainSends: 0 }); w.clk.add(3 * DAY);
    await resume(); await release(id!); await run();
    await match(row(id!), { status: "sent" }); expect(provider.calls).toHaveLength(2);
  });

  it("stays inside its tenant, works on a read-only plan and is closed to raw writes from another tenant", async () => {
    const [id] = await approved();
    await w.ob().stopAgents({}, uid()); await match(w.o().getAgentStop(), { stopped: false, held: [] });
    await stop(); await expect(discard(id!, w.ob())).rejects.toBeInstanceOf(TenantDenied);
    await match(w.ob().getAgentStop(), { stopped: true, heldCount: 0 });
    for (const t of ["agent_stops", "agent_send_holds"]) {
      expect((await w.runB(`SELECT 1 FROM ${t} WHERE tenant_id=$1`, [w.a])).rowCount).toBe(0);
      await expect(w.runA(`DELETE FROM ${t}`)).rejects.toMatchObject({ code: "42501" });
    }
    expect((await w.runB("UPDATE agent_send_holds SET decision='released', decided_at=now(), decided_by=$1", [w.ownerB])).rowCount).toBe(0);
    await expect(w.exec("UPDATE agent_send_holds SET decision=NULL")).rejects.toMatchObject({ code: "42501" });
    await resume();
    await w.exec("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)"
      + " VALUES ($1,'studio','month','canceled',$2,$2,$2)", [w.a, w.clk.clock.now()]);
    try {
      await match(stop().then((r) => r.result), { stopped: true }); await discard(id!);
      await expectErr(resume(), "Conflict", "plan_read_only");
    } finally { await w.exec("UPDATE tenant_plans SET status='active', read_only_after=NULL WHERE tenant_id=$1", [w.a]); w.clk.add(DAY); }
  });
});
