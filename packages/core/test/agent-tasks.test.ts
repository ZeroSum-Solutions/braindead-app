// Seats and durable tasks (agents.md G-23..G-27) under the runtime role.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_KINDS, SEATS, SEAT_CATALOG, TASK_ACTIONS, TASK_CATALOG, TASK_FAILURES, TenantDenied, ValidationFailed, type AgentTaskStatus,
  type AgentTaskType, type Seat, type TaskFailure,
} from "@zs/contracts";
import * as core from "../src/index.js";
import {
  AGENT_KIND_LANES, agentActorId, createFakeFollowUpModel, createSeatSession, directDispatch, memberAuthorize, openTaskSteps,
  seatActorId, seatAuthorizeFor, setGlobalAgentSwitch, type TaskClaim,
} from "../src/index.js";
import { DAY, HOUR, eq, expectAll, expectErr, holdLock, match, mkCmd, openFollowUpWorld, uid, waitForLock } from "./edge-helpers.js";

const LEASE = 60_000, MIN = 60_000;
const WORK = ["agent.task.claim", "agent.task.expire", "agent.task.complete", "agent.task.fail", "agent.task.wait", "agent.task.settle"];
/** The tables of G-23, G-24 and G-26, written out: the code must match them, not itself. */
const CATALOG: Record<Seat, { lane: string; agentKinds: string[]; actions: string[] }> = {
  chief_of_staff: { lane: "personal_data", agentKinds: [], actions: ["agent.task.queue", "agent.task.cancel"] },
  assistant: { lane: "personal_data", agentKinds: ["inquiry_followup", "document_intake"], actions: ["agent.task.queue", "agent.task.cancel", ...WORK] },
  sales: { lane: "personal_data", agentKinds: [], actions: [] },
  front_desk: { lane: "personal_data", agentKinds: ["appointment_reminder", "review_request", "voice_receptionist"], actions: [] },
  marketer: { lane: "no_personal_data", agentKinds: [], actions: [] }, bookkeeper: { lane: "personal_data", agentKinds: [], actions: [] },
};
const MOVES = ["queued claimed", "queued cancelled", "claimed queued", "claimed waiting_approval", "claimed done", "claimed failed",
  "claimed cancelled", "waiting_approval done", "waiting_approval cancelled"];
const RETRIES: [TaskFailure, number, number][] = [["lease_expired", 3, 0], ["worker_error", 5, MIN / 2], ["model_error", 5, MIN],
  ["model_invalid", 2, 0], ["limit_reached", 8, HOUR], ["input_gone", 1, 0], ["refused", 1, 0]];
let w: Awaited<ReturnType<typeof openFollowUpWorld>>, contactId: string, intakeItemId: string;
const seat = (s: Seat, tid = w.a) => createSeatSession(w.deps(), tid, s);
const chief = () => seat("chief_of_staff"), worker = () => seat("assistant");
const queue = (key: string = uid()) => chief().queue(key, "booking_reply", { contactId, intakeItemId }, w.owner);
const claimed = async () => worker().claim((await queue()).id, LEASE);
const row = (id: string) => w.one("SELECT status,attempts,lease_token,failure_counts,last_failure FROM agent_tasks WHERE id=$1", [id]);
const steps = async (id: string, want: readonly object[]) =>
  expect((await w.service((tx) => openTaskSteps(tx, w.clk.clock.now()))).filter((s) => s.taskId === id)).toMatchObject(want);
const events = (type: string, id: string) => w.cnt("outbox", "event_type=$1 AND payload->'target'->>'id'=$2", [type, id]);
const lost = (p: Promise<unknown>) => expectErr(p, "Conflict", "lease_lost");
const raw = (s: Seat, action: string, id: string, payload: object = {}, key = uid()) =>
  directDispatch(w.deps(), w.a, seatActorId(w.a, s), seatAuthorizeFor(s))(mkCmd(w.a, action, "agent_task", id, { taskId: id, ...payload }, key));
const plan = (readOnly: boolean) => w.exec(`INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)
  VALUES ($1,'studio','month',$2,$3,$4,$4) ON CONFLICT (tenant_id) DO UPDATE SET status=$2, read_only_after=$3`,
[w.a, readOnly ? "canceled" : "active", readOnly ? w.clk.clock.now() : null, w.clk.clock.now()]);
/** A real proposal: the follow-up agent drafts a reply and asks for the send. */
const proposal = async () => {
  await w.nextEpoch(); await w.dueInquiries(1);
  const d = (await w.sch()).decisions[0]!;
  return { replyId: d.replyId!, approvalId: d.approvalId! };
};

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true); });
afterAll(() => w?.close());
beforeEach(async () => { await w.nextEpoch(); ({ contactId, itemId: intakeItemId } = await w.inquiry()); });

describe("seat catalog (G-23)", () => {
  it("is the table of the contract, with each kind in one seat on its lane and two delegated types", () => {
    expect(SEAT_CATALOG).toEqual(CATALOG);
    expect(SEATS.flatMap((s) => CATALOG[s].agentKinds).sort()).toEqual([...AGENT_KINDS].sort());
    for (const s of SEATS) for (const k of SEAT_CATALOG[s].agentKinds) expect(AGENT_KIND_LANES[k]).toBe(CATALOG[s].lane);
    const delegated = { seat: "assistant", queuedBy: "chief_of_staff" }; // ADR 0004: only these two.
    expect(TASK_CATALOG).toMatchObject({ booking_reply: delegated, order_reply: delegated, inquiry_followup_run: { seat: "assistant", queuedBy: "assistant" } });
    expect(Object.keys(TASK_CATALOG)).toHaveLength(3);
    expect(new Set(SEATS.map((s) => seatActorId(w.a, s))).size).toBe(SEATS.length);
  });

  it("denies a seat every action outside its entry, another seat's principal, and every member", async () => {
    // Every action any exported handler map registers, sends and approvals included.
    const all = [...new Set(Object.values(core).flatMap((v) => typeof v === "object" && v !== null
      && Object.values(v).some((x) => typeof (x as { handle?: unknown } | null)?.handle === "function") ? Object.keys(v) : []))];
    expect(all).toEqual(expect.arrayContaining(["approval.approve", "inbox.reply.send", "booking.create", "suppression.record", ...TASK_ACTIONS]));
    expect(all.length).toBeGreaterThan(110);
    for (const s of SEATS) {
      const run = directDispatch(w.deps(), w.a, seatActorId(w.a, s), seatAuthorizeFor(s));
      for (const a of all.filter((x) => !CATALOG[s].actions.includes(x)))
        await expect(run(mkCmd(w.a, a, "agent_task", uid(), {})), `${s} ${a}`).rejects.toBeInstanceOf(TenantDenied);
    }
    const { task, leaseToken } = await claimed();
    await expectAll([
      () => directDispatch(w.deps(), w.a, seatActorId(w.a, "sales"), seatAuthorizeFor("assistant"))(
        mkCmd(w.a, "agent.task.complete", "agent_task", task.id, { taskId: task.id, leaseToken, result: {} })),
      ...TASK_ACTIONS.map((a) => () => directDispatch(w.deps(), w.a, w.owner, memberAuthorize(w.a, w.owner))(
        mkCmd(w.a, a, "agent_task", task.id, { taskId: task.id }))),
      // The authorize hook lets the action through; the handler still ties the task to its own seat.
      () => directDispatch(w.deps(), w.a, seatActorId(w.a, "front_desk"), async () => undefined)(
        mkCmd(w.a, "agent.task.complete", "agent_task", task.id, { taskId: task.id, leaseToken, result: {} })),
    ], TenantDenied);
    await match(row(task.id), { status: "claimed" });
  });
});

describe("durable tasks (G-24..G-26)", () => {
  it("lets one of many workers claim a task", async () => {
    const t = await queue();
    const res = await Promise.allSettled(Array.from({ length: 8 }, () => worker().claim(t.id, LEASE)));
    const won = res.filter((r): r is PromiseFulfilledResult<TaskClaim> => r.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const r of res) if (r.status === "rejected") expect(r.reason).toMatchObject({ details: { reason: "task_not_claimable" } });
    await match(row(t.id), { status: "claimed", attempts: 1, lease_token: won[0]!.value.leaseToken });
    await eq(events("agent.task.claim", t.id), 1);
  });

  it("recovers a task whose worker died: the lease ends, the task is queued again and done once", async () => {
    const t = await queue(), model = createFakeFollowUpModel(), prompt = { customerName: "Halden Guest", company: { name: "Tenant A" } } as never;
    const replyId = uid(), work = async () => ((await model.draft(prompt, new AbortController().signal)).output ? { replyId } : {});
    const first = await worker().claim(t.id, LEASE), late = async () => {
      await lost(worker().complete(first, { replyId })); await lost(worker().fail(first, "worker_error"));
      await lost(worker().waitForApproval(first, uid()));
    };
    await work(); // The process dies here: nothing was completed.
    await expectErr(worker().expire(t.id, 1), "Conflict", "lease_active"); await steps(t.id, []);
    w.clk.add(LEASE);
    await late(); // At its end a lease is worth nothing, swept or not.
    await steps(t.id, [{ step: "expire", tenantId: w.a, seat: "assistant", type: "booking_reply", attempt: 1 }]);
    await match(worker().expire(t.id, 1), { status: "queued", attempt: 1, lastFailure: "lease_expired", leaseExpiresAt: null });
    await steps(t.id, [{ step: "claim", attempt: 1 }]);
    const second = await worker().claim(t.id, LEASE);
    await late();
    await match(worker().expire(t.id, 1), { status: "queued", attempt: 1 }); // A replay of the first sweep moves nothing,
    await lost(raw("assistant", "agent.task.expire", t.id, { attempt: 1 })); // and neither does a new sweep that saw claim one.
    await match(row(t.id), { status: "claimed", attempts: 2, lease_token: second.leaseToken });
    await match(worker().complete(second, await work()), { status: "done", attempt: 2, result: { replyId } });
    expect(model.prompts).toHaveLength(2);
    w.clk.add(DAY); await steps(t.id, []);
  });

  it("completes once however often it is asked, and never after another end", async () => {
    const c = await claimed(), { id } = c.task, result = { replyId: uid() };
    const [a, b] = await Promise.all([worker().complete(c, result), worker().complete(c, result)]);
    expect(b).toEqual(a);
    w.clk.add(DAY); expect(await worker().complete(c, result)).toEqual(a);
    await eq(events("agent.task.complete", id), 1);
    await expectErr(worker().complete(c, { replyId: uid() }), "IdempotencyConflict");
    await lost(raw("assistant", "agent.task.complete", id, { leaseToken: c.leaseToken, result }));
    await lost(worker().fail(c, "worker_error")); await expectErr(chief().cancel(id), "Conflict", "task_not_cancellable");
    await match(row(id), { status: "done" });
    const again = await queue("same-key"); expect(await queue("same-key")).toEqual(again);
  });

  it("takes only the result its type names: IDs, counts and fixed words, never a customer's text", async () => {
    const reply = await claimed(), t = await worker().queue(uid(), "inquiry_followup_run", { runId: uid() }, null), run = await worker().claim(t.id, LEASE);
    const done = { status: "completed", drafted: 1, skipped: 0, stopReason: null };
    const bad = (c: TaskClaim, result: object) => () => raw("assistant", "agent.task.complete", c.task.id, { leaseToken: c.leaseToken, result });
    await expectAll([
      ...[{ note: "Call Mira on Monday" }, { name: "mira" }, { replyId: "mira" }, done].map((r) => bad(reply, r)),
      ...[{}, { replyId: uid() }, { ...done, stopReason: "mira" }, { ...done, name: "mira" }, { ...done, drafted: -1 }].map((r) => bad(run, r)),
    ], ValidationFailed);
    await match(worker().complete(reply), { status: "done", result: {} }); await match(worker().complete(run, done), { status: "done", result: done });
  });

  it("reads the clock after the row lock, so a completion that waited past its lease is late", async () => {
    const c = await claimed(), held = await holdLock((work) => w.fixture.a.run(work), "SELECT 1 FROM agent_tasks WHERE id=$1 FOR SHARE", [c.task.id]);
    const done = lost(worker().complete(c)); await waitForLock(w.database.pool, held.pid); w.clk.add(LEASE); held.release(); await held.done;
    await done; await match(row(c.task.id), { status: "claimed" });
  });

  it("bounds a lease and lets only the sweep report one that ended", async () => {
    const t = await queue();
    await expectAll([() => worker().claim(t.id, 999), () => worker().claim(t.id, HOUR + 1)], ValidationFailed);
    await match(worker().claim(t.id, HOUR).then((c) => c.task), { leaseExpiresAt: new Date(w.clk.now + HOUR).toISOString() });
    const c = await claimed(); await expect(worker().fail(c, "lease_expired")).rejects.toBeInstanceOf(ValidationFailed);
    expect(TASK_FAILURES).toEqual(Object.fromEntries(RETRIES.map(([f, max, delayMs]) => [f, { max, delayMs }])));
  });

  it.each(RETRIES.slice(1))("retries %s by its own rule", async (failure, max, first) => {
    const t = await queue(); let c = await worker().claim(t.id, LEASE);
    for (let n = 1; n < max; n += 1) {
      const wait = Math.min(first * 2 ** (n - 1), 6 * HOUR);
      await match(worker().fail(c, failure), { status: "queued", lastFailure: failure,
        nextAttemptAt: new Date(w.clk.now + wait).toISOString() });
      if (wait) { w.clk.add(wait - 1); await expectErr(worker().claim(t.id, LEASE), "Conflict", "task_not_claimable"); w.clk.add(1); }
      c = await worker().claim(t.id, LEASE);
    }
    await match(worker().fail(c, failure), { status: "failed", attempt: max, finishedAt: expect.any(String) });
    await steps(t.id, []);
  });

  it("counts each failure type by itself and stops a task whose workers keep dying", async () => {
    const t = await queue();
    for (const n of [1, 2]) { await worker().claim(t.id, LEASE); w.clk.add(LEASE); await worker().expire(t.id, n); }
    await worker().fail(await worker().claim(t.id, LEASE), "model_invalid");
    await match(row(t.id), { status: "queued", failure_counts: { lease_expired: 2, model_invalid: 1 } });
    await worker().claim(t.id, LEASE); w.clk.add(LEASE);
    await match(worker().expire(t.id, 4), { status: "failed", lastFailure: "lease_expired", attempt: 4 });
  });

  it("claims nothing while the global switch is off, and closes work after the plan became read-only", async () => {
    const [t, dead, gone, c] = [await queue(), await queue(), await claimed(), await claimed()];
    const flip = (killed: boolean) => w.service((tx) => setGlobalAgentSwitch(tx, { killed, now: w.clk.clock.now() }));
    // A claim that asks while the switch is being flipped waits for it and then sees it.
    const held = await holdLock(w.service, "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-global-switch', 0))", []);
    const off = flip(true); await waitForLock(w.database.pool, held.pid);
    const claim = expectErr(worker().claim(t.id, LEASE), "Conflict", "global_killed");
    await waitForLock(w.database.pool, held.pid, 2); held.release(); await held.done; await off; await claim;
    await match(worker().fail(gone, "worker_error"), { status: "queued" }); await match(chief().cancel(dead.id), { status: "cancelled" });
    await match(worker().complete(c), { status: "done" });
    await flip(false); const open = await claimed();
    await plan(true);
    try {
      await expectErr(worker().claim(t.id, LEASE), "Conflict", "plan_read_only"); await expectErr(queue(), "Conflict", "plan_read_only");
      await match(worker().complete(open), { status: "done" }); await match(chief().cancel(t.id), { status: "cancelled" });
    } finally { await plan(false); }
  });
});

describe("finding work across tenants (G-24)", () => {
  const find = (limit: number, types?: readonly AgentTaskType[]) =>
    w.service((tx) => openTaskSteps(tx, w.clk.clock.now(), { limit, ...(types ? { types } : {}) }));
  it("takes turns between tenants and leaves out claims that would be refused", async () => {
    w.clk.add(400 * DAY); // Everything the tests above left open is due, and all of it is tenant A's.
    for (let i = 0; i < 5; i += 1) await queue();
    const dead = await claimed(); w.clk.add(LEASE);
    const other = await seat("assistant", w.b).queue(uid(), "inquiry_followup_run", { runId: uid() }, null);
    expect((await find(2)).map((s) => s.tenantId).sort()).toEqual([w.a, w.b].sort());
    expect((await find(100, ["inquiry_followup_run"])).filter((s) => s.step === "claim").every((s) => s.type === "inquiry_followup_run")).toBe(true);
    const only = async (tid: string) => (await find(100)).filter((s) => s.step === "claim" && s.tenantId === tid).length;
    expect(await only(w.a)).toBeGreaterThan(4);
    await plan(true);
    expect(await only(w.a)).toBe(0); expect(await only(w.b)).toBe(1);
    expect((await find(100)).filter((s) => s.taskId === dead.task.id)).toMatchObject([{ step: "expire" }]);
    await plan(false);
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: true, now: w.clk.clock.now() }));
    expect((await find(100)).every((s) => s.step !== "claim")).toBe(true);
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: false, now: w.clk.clock.now() }));
    await match(seat("assistant", w.b).cancel(other.id), { status: "cancelled" });
  });
});

describe("approvals, cancelling and delegation (G-24, G-27)", () => {
  it("waits for the owner and follows the approval record, not the caller", async () => {
    const p = await proposal(), c = await claimed(), { id } = c.task;
    await match(worker().waitForApproval(c, p.approvalId), { status: "waiting_approval", approvalId: p.approvalId, leaseExpiresAt: null });
    await expectErr(worker().settle(id), "Conflict", "approval_open"); await steps(id, []);
    await expectErr(chief().cancel(id), "Conflict", "task_not_cancellable"); await lost(worker().complete(c));
    const twin = await claimed();
    await expectErr(worker().waitForApproval(twin, p.approvalId), "Conflict", undefined, { constraint: "agent_tasks_approval" });
    await w.o().approveReply(p.replyId, {}, uid());
    await steps(id, [{ step: "settle" }]); await match(worker().settle(id), { status: "done" });
    for (const end of ["discard", "reject", "expire"] as const) {
      const q = await proposal(), d = await claimed(); await worker().waitForApproval(d, q.approvalId);
      if (end === "discard") await w.o().discardReply(q.replyId, {}, uid());
      else if (end === "reject") await w.o().rejectApproval(q.approvalId, {}, uid()); else w.clk.add(8 * DAY);
      await steps(d.task.id, [{ step: "settle" }]); await match(worker().settle(d.task.id), { status: "cancelled" });
    }
    const mine = await w.o().requestApproval({ action: { actionType: "crm.stage.rename", target: { type: "stage", id: uid() },
      payload: { stageId: uid(), name: "New" } }, summary: "Rename" }, uid());
    // Nor another seat's: a review request sits with the front desk.
    const theirs = uid(); await w.runA(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
      VALUES ($1,$2,'inbox.reply.send','inbox_reply',$2,'{}','Review',$3,now(),now() + interval '1 day')`, [w.a, theirs, agentActorId(w.a, "review_request")]);
    for (const id of [mine.result.id, theirs]) await expect(worker().waitForApproval(await claimed(), id)).rejects.toBeInstanceOf(TenantDenied);
  });

  it("runs no approval: a step that names one is refused, so a seat cannot mark its own proposal as done", async () => {
    const { approvalId } = await proposal(), { task, leaseToken } = await claimed(), taskId = task.id, now = { taskId, leaseToken };
    const go = (s: Seat, action: string, id: string, payload: object) => () => directDispatch(w.deps(), w.a, seatActorId(w.a, s), seatAuthorizeFor(s))(
      { ...mkCmd(w.a, action, "agent_task", id, payload as never), approvalReference: { tenantId: w.a, id: approvalId } });
    const fresh = uid();
    await expectAll([
      go("assistant", "agent.task.wait", taskId, { ...now, approvalId }), go("assistant", "agent.task.complete", taskId, { ...now, result: {} }),
      go("assistant", "agent.task.fail", taskId, { ...now, failure: "refused" }), go("chief_of_staff", "agent.task.cancel", taskId, { taskId }),
      go("chief_of_staff", "agent.task.queue", fresh, { taskId: fresh, type: "booking_reply", input: { contactId, intakeItemId }, onBehalfOf: w.owner }),
    ], TenantDenied);
    await match(w.o().getApproval(approvalId), { status: "pending", executedActionId: null }); await match(row(taskId), { status: "claimed" });
  });

  it("settles as done when the approved send commits while the approval runs out", async () => {
    const p = await proposal(), c = await claimed(); await worker().waitForApproval(c, p.approvalId);
    const send = await holdLock(w.service, `WITH held AS (SELECT id FROM approvals WHERE tenant_id=$1 AND id=$2 FOR SHARE)
      INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,approval_reference,idempotency_key,result,created_at)
      SELECT $1,$3,$4,'inbox.reply.send','{}','{}',jsonb_build_object('tenantId',$1::text,'id',id::text),$5,'{}',now() FROM held`,
    [w.a, p.approvalId, uid(), w.owner, uid()]);
    w.clk.add(8 * DAY);
    const settled = worker().settle(c.task.id);
    await waitForLock(w.database.pool, send.pid); send.release(); await send.done;
    await match(settled, { status: "done" });
  });

  it("reads the clock after the approval lock, so an approval that ran out during the wait closes the task", async () => {
    const p = await proposal(), c = await claimed(); await worker().waitForApproval(c, p.approvalId);
    const held = await holdLock(w.service, "SELECT 1 FROM approvals WHERE tenant_id=$1 AND id=$2 FOR SHARE", [w.a, p.approvalId]);
    const settled = worker().settle(c.task.id);
    await waitForLock(w.database.pool, held.pid); w.clk.add(8 * DAY); held.release(); await held.done;
    await match(settled, { status: "cancelled", finishedAt: w.clk.clock.now().toISOString() });
  });

  it("cancels queued and claimed work for the seat that queued it, and the worker's lease is gone", async () => {
    const t = await queue(), c = await claimed();
    await expect(raw("assistant", "agent.task.cancel", t.id)).rejects.toBeInstanceOf(TenantDenied);
    await match(chief().cancel(t.id), { status: "cancelled", attempt: 0 }); await match(chief().cancel(c.task.id), { status: "cancelled" });
    await lost(worker().complete(c)); await expectErr(worker().claim(t.id, LEASE), "Conflict", "task_not_claimable");
    const own = await worker().queue(uid(), "inquiry_followup_run", { runId: uid() }, null);
    await expect(chief().cancel(own.id)).rejects.toBeInstanceOf(TenantDenied);
    await match(worker().cancel(own.id), { status: "cancelled" });
  });

  it("delegates only booking and order replies, about this tenant's records, for a member", async () => {
    const foreign = uid(), at = w.clk.clock.now();
    await w.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,created_at,updated_at) VALUES ($1,$2,'Other',$3,$3)", [w.b, foreign, at]);
    const q = (s: Seat, type: AgentTaskType, input: Record<string, string>, by: string | null = w.owner) => () => seat(s).queue(uid(), type, input, by);
    await expectAll([
      q("assistant", "booking_reply", { contactId, intakeItemId }), q("chief_of_staff", "inquiry_followup_run", { runId: uid() }),
      q("chief_of_staff", "booking_reply", { contactId: foreign, intakeItemId }), q("chief_of_staff", "booking_reply", { contactId, bookingId: uid() }),
      q("chief_of_staff", "booking_reply", { contactId, intakeItemId: uid() }),
      q("chief_of_staff", "order_reply", { contactId, connectionId: uid(), orderId: "1001" }),
      q("chief_of_staff", "booking_reply", { contactId, intakeItemId }, w.ownerB), q("front_desk", "booking_reply", { contactId, intakeItemId }),
    ], TenantDenied);
    await expectAll([
      q("chief_of_staff", "booking_reply", { contactId, intakeItemId, note: "Call Mira" }), q("chief_of_staff", "booking_reply", { intakeItemId }),
      q("chief_of_staff", "booking_reply", { contactId }), q("chief_of_staff", "booking_reply", { contactId, intakeItemId }, null),
      q("chief_of_staff", "order_reply", { contactId, connectionId: uid(), orderId: "Mira says it broke" }),
    ], ValidationFailed);
    const conn = uid();
    await w.exec("INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,"
      + "last_checked_at,created_at,updated_at) SELECT $1,$2,'native','shopify','1','task.myshopify.com','Shop','active',id,$4,$4,$4"
      + " FROM tenant_members WHERE tenant_id=$1 AND user_id=$3",
    [w.a, conn, w.owner, at]);
    await match(chief().queue(uid(), "order_reply", { contactId, connectionId: conn, orderId: "1001" }, w.staff),
      { seat: "assistant", status: "queued", requestedBy: seatActorId(w.a, "chief_of_staff"), onBehalfOf: w.staff });
  });

  it("lets the database make the moves of the contract and no other", async () => {
    const { approvalId } = await proposal(), all: AgentTaskStatus[] = ["queued", "claimed", "waiting_approval", "done", "failed", "cancelled"];
    const to = (s: AgentTaskStatus) => `status='${s}', attempts=attempts+${s === "claimed" ? 1 : 0}, last_failure='refused',
      lease_token=${s === "claimed" ? "id" : "NULL"}, lease_expires_at=${s === "claimed" ? "now()" : "NULL"},
      finished_at=${["done", "failed", "cancelled"].includes(s) ? "now()" : "NULL"}${s === "waiting_approval" ? `, approval_id='${approvalId}'` : ""}`;
    const path: Record<AgentTaskStatus, AgentTaskStatus[]> = { queued: [], claimed: ["claimed"], waiting_approval: ["claimed", "waiting_approval"],
      done: ["claimed", "done"], failed: ["claimed", "failed"], cancelled: ["cancelled"] };
    const allowed = new Set<string>(), refused = new Set<string>();
    for (const from of all) for (const next of all) await w.fixture.a.run(async (tx) => {
      const go = (set: string) => tx.query(`UPDATE agent_tasks SET ${set} WHERE id=$1`, [contactId]);
      await tx.query("INSERT INTO agent_tasks (tenant_id,id,seat,task_type,input,requested_by,next_attempt_at,created_at,updated_at)"
        + " VALUES ($1,$2,'assistant','inquiry_followup_run','{}',$2,now(),now(),now())", [w.a, contactId]);
      for (const s of path[from]) await go(to(s));
      await go(to(next)).then(() => allowed.add(`${from} ${next}`), (e: { constraint?: string }) => refused.add(e.constraint!));
      throw new Error("undo");
    }).catch(() => undefined);
    expect([...allowed].sort()).toEqual([...MOVES].sort()); expect([...refused]).toEqual(["agent_tasks_guard"]);
  });

  it("keeps a task inside its tenant and refuses every move the state machine does not name, for raw SQL too", async () => {
    const c = await claimed(), { id } = c.task;
    await expect(seat("assistant", w.b).complete(c)).rejects.toBeInstanceOf(TenantDenied);
    expect((await w.runB("SELECT 1 FROM agent_tasks WHERE tenant_id=$1", [w.a])).rowCount).toBe(0);
    expect((await w.runB("UPDATE agent_tasks SET status='cancelled' WHERE id=$1", [id])).rowCount).toBe(0);
    const bad = (sql: string, e: object) => expect(w.runA(`UPDATE agent_tasks SET ${sql} WHERE id=$1`, [id]), sql).rejects.toMatchObject(e);
    const guard = { code: "23514", constraint: "agent_tasks_guard" }, idle = "lease_token=NULL, lease_expires_at=NULL";
    await bad("attempts=9", guard); await bad(`status='queued', attempts=0, ${idle}`, guard);
    await bad("lease_expires_at=lease_expires_at + interval '1 day'", guard);
    await bad("input='{}'", { code: "42501" }); await bad("seat='sales'", { code: "42501" });
    await bad("status='done', finished_at=now()", { code: "23514", constraint: "agent_tasks_lease_state" });
    await expect(w.exec("UPDATE agent_tasks SET status='cancelled' WHERE id=$1", [id])).rejects.toMatchObject({ code: "42501" });
    await expect(w.runA("DELETE FROM agent_tasks WHERE id=$1", [id])).rejects.toMatchObject({ code: "42501" });
    await worker().complete(c); await bad("status='queued', finished_at=NULL, result=NULL", guard); await bad("result='{}'", guard);
    await expect(w.runA("INSERT INTO agent_tasks (tenant_id,id,seat,task_type,input,status,requested_by,next_attempt_at,created_at,updated_at,"
      + "finished_at) VALUES ($1,$2,'assistant','booking_reply','{}','done',$2,now(),now(),now(),now())", [w.a, uid()])).rejects.toMatchObject(guard);
    await expect(w.runA("INSERT INTO agent_tasks (tenant_id,id,seat,task_type,input,failure_counts,requested_by,next_attempt_at,created_at,updated_at)"
      + " VALUES ($1,$2,'assistant','inquiry_followup_run','{}','{\"refused\":1}',$2,now(),now(),now())", [w.a, uid()])).rejects.toMatchObject(guard);
    for (const [who, type, constraint] of [["sales", "inquiry_followup_run", "agent_tasks_seat_type"], ["assistant", "booking_reply", "agent_tasks_delegated"]])
      await expect(w.runA("INSERT INTO agent_tasks (tenant_id,id,seat,task_type,input,requested_by,next_attempt_at,created_at,updated_at)"
        + " VALUES ($1,$2,$3,$4,'{}',$2,now(),now(),now())", [w.a, uid(), who, type])).rejects.toMatchObject({ constraint });
  });
});
