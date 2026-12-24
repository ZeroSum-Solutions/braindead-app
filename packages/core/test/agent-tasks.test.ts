// Seats and durable tasks (agents.md G-23..G-27) under the runtime role.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_KINDS, SEATS, SEAT_CATALOG, TASK_ACTIONS, TASK_CATALOG, TASK_FAILURES, TASK_WORK_ACTIONS, TenantDenied, ValidationFailed,
  agentTaskTypeSchema, type AgentTaskType, type Seat, type TaskFailure,
} from "@zs/contracts";
import {
  ACTION_PERMISSIONS, AGENT_ACTIONS, AGENT_KIND_LANES, PAYLOAD_PERMISSION_ACTIONS, createFakeFollowUpModel, createSeatSession,
  directDispatch, memberAuthorize, openTaskSteps, seatActorId, seatAuthorizeFor, setGlobalAgentSwitch, type TaskClaim,
} from "../src/index.js";
import { DAY, HOUR, eq, expectAll, expectErr, holdLock, match, mkCmd, openFollowUpWorld, uid, waitForLock } from "./edge-helpers.js";

const LEASE = 60_000;
let w: Awaited<ReturnType<typeof openFollowUpWorld>>, contactId: string;
const seat = (s: Seat, tid = w.a) => createSeatSession(w.deps(), tid, s);
const chief = () => seat("chief_of_staff"), worker = () => seat("assistant");
const queue = (key: string = uid()) => chief().queue(key, "booking_reply", { contactId }, w.owner);
const claimed = async () => worker().claim((await queue()).id, LEASE);
const row = (id: string) => w.one("SELECT status,attempts,lease_token,failure_counts,last_failure FROM agent_tasks WHERE id=$1", [id]);
const steps = async (id: string, want: readonly object[]) =>
  expect((await w.service((tx) => openTaskSteps(tx, w.clk.clock.now()))).filter((s) => s.taskId === id)).toMatchObject(want);
const events = (type: string, id: string) => w.cnt("outbox", "event_type=$1 AND payload->'target'->>'id'=$2", [type, id]);
const lost = (p: Promise<unknown>) => expectErr(p, "Conflict", "lease_lost");
const raw = (s: Seat, action: string, id: string, payload: object = {}, key = uid()) =>
  directDispatch(w.deps(), w.a, seatActorId(w.a, s), seatAuthorizeFor(s))(mkCmd(w.a, action, "agent_task", id, { taskId: id, ...payload }, key));
/** A real proposal: the follow-up agent drafts a reply and asks for the send. */
const proposal = async () => {
  await w.nextEpoch(); await w.dueInquiries(1);
  const d = (await w.sch()).decisions[0]!;
  return { replyId: d.replyId!, approvalId: d.approvalId! };
};

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true); });
afterAll(() => w?.close());
beforeEach(async () => { await w.nextEpoch(); contactId = (await w.inquiry()).contactId; });

describe("seat catalog (G-23)", () => {
  it("puts each kind in one seat on its lane and gives every task type a seat that can do it", () => {
    expect(SEATS.flatMap((s) => SEAT_CATALOG[s].agentKinds).sort()).toEqual([...AGENT_KINDS].sort());
    for (const s of SEATS) for (const k of SEAT_CATALOG[s].agentKinds) expect(AGENT_KIND_LANES[k]).toBe(SEAT_CATALOG[s].lane);
    for (const t of agentTaskTypeSchema.options) {
      expect(SEAT_CATALOG[TASK_CATALOG[t].seat].actions).toEqual(expect.arrayContaining([...TASK_WORK_ACTIONS]));
      expect(SEAT_CATALOG[TASK_CATALOG[t].queuedBy].actions).toContain("agent.task.queue");
    }
    // Only booking and order replies are delegated from one seat to another (ADR 0004).
    expect(agentTaskTypeSchema.options.filter((t) => TASK_CATALOG[t].seat !== TASK_CATALOG[t].queuedBy)).toEqual(["booking_reply", "order_reply"]);
    expect(new Set(SEATS.map((s) => seatActorId(w.a, s))).size).toBe(SEATS.length);
  });

  it("denies a seat every action outside its entry, another seat's principal, and every member", async () => {
    const all = [...new Set([...Object.keys(ACTION_PERMISSIONS), ...PAYLOAD_PERMISSION_ACTIONS, ...AGENT_ACTIONS, ...TASK_ACTIONS])];
    expect(all.length).toBeGreaterThan(70);
    for (const s of SEATS) {
      const run = directDispatch(w.deps(), w.a, seatActorId(w.a, s), seatAuthorizeFor(s));
      for (const a of all.filter((x) => !SEAT_CATALOG[s].actions.includes(x)))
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
    const work = async (c: TaskClaim) => {
      const { output } = await model.draft(prompt, new AbortController().signal);
      return { drafted: output ? 1 : 0, attempt: c.task.attempt };
    };
    const first = await worker().claim(t.id, LEASE);
    await work(first); // The process dies here: nothing was completed.
    await expectErr(worker().expire(t.id, 1), "Conflict", "lease_active"); await steps(t.id, []);
    w.clk.add(LEASE);
    await lost(worker().complete(first, { drafted: 1 })); // At its end a lease is worth nothing, swept or not.
    await steps(t.id, [{ step: "expire", tenantId: w.a, seat: "assistant", type: "booking_reply", attempt: 1 }]);
    await match(worker().expire(t.id, 1), { status: "queued", attempt: 1, lastFailure: "lease_expired", leaseExpiresAt: null });
    await steps(t.id, [{ step: "claim", attempt: 1 }]);
    const second = await worker().claim(t.id, LEASE);
    await lost(worker().complete(first, { drafted: 1 })); await lost(worker().fail(first, "worker_error"));
    await match(worker().expire(t.id, 1), { status: "queued", attempt: 1 }); // A replay of the first sweep moves nothing.
    await match(row(t.id), { status: "claimed", attempts: 2, lease_token: second.leaseToken });
    await match(worker().complete(second, await work(second)), { status: "done", attempt: 2, result: { drafted: 1, attempt: 2 } });
    expect(model.prompts).toHaveLength(2);
    w.clk.add(DAY); await steps(t.id, []);
  });

  it("completes once however often it is asked, and never after another end", async () => {
    const c = await claimed(), { id } = c.task, result = { drafted: 1 };
    const [a, b] = await Promise.all([worker().complete(c, result), worker().complete(c, result)]);
    expect(b).toEqual(a);
    w.clk.add(DAY); expect(await worker().complete(c, result)).toEqual(a);
    await eq(events("agent.task.complete", id), 1);
    await expectErr(worker().complete(c, { drafted: 2 }), "IdempotencyConflict");
    await lost(raw("assistant", "agent.task.complete", id, { leaseToken: c.leaseToken, result }));
    await lost(worker().fail(c, "worker_error")); await expectErr(chief().cancel(id), "Conflict", "task_not_cancellable");
    await match(row(id), { status: "done" });
    const again = await queue("same-key"); expect(await queue("same-key")).toEqual(again);
    await expect(raw("assistant", "agent.task.complete", id, { leaseToken: uid(), result: { note: "Call Mira on Monday" } }))
      .rejects.toBeInstanceOf(ValidationFailed);
  });

  it.each(Object.entries(TASK_FAILURES).filter(([f]) => f !== "lease_expired"))("retries %s by its own rule", async (failure, rule) => {
    const t = await queue(); let c = await worker().claim(t.id, LEASE);
    for (let n = 1; n < rule.max; n += 1) {
      const wait = Math.min(rule.delayMs * 2 ** (n - 1), 6 * HOUR);
      await match(worker().fail(c, failure as TaskFailure), { status: "queued", lastFailure: failure,
        nextAttemptAt: new Date(w.clk.now + wait).toISOString() });
      if (wait) { w.clk.add(wait - 1); await expectErr(worker().claim(t.id, LEASE), "Conflict", "task_not_claimable"); w.clk.add(1); }
      c = await worker().claim(t.id, LEASE);
    }
    await match(worker().fail(c, failure as TaskFailure), { status: "failed", attempt: rule.max, finishedAt: expect.any(String) });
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
    const t = await queue(), c = await claimed();
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: true, now: w.clk.clock.now() }));
    await expectErr(worker().claim(t.id, LEASE), "Conflict", "global_killed");
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: false, now: w.clk.clock.now() }));
    await w.exec("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)"
      + " VALUES ($1,'studio','month','canceled',$2,$2,$2)", [w.a, w.clk.clock.now()]);
    try {
      await expectErr(worker().claim(t.id, LEASE), "Conflict", "plan_read_only"); await expectErr(queue(), "Conflict", "plan_read_only");
      await match(worker().complete(c), { status: "done" }); await match(chief().cancel(t.id), { status: "cancelled" });
    } finally { await w.exec("UPDATE tenant_plans SET status='active', read_only_after=NULL WHERE tenant_id=$1", [w.a]); }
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
    await expect(worker().waitForApproval(await claimed(), mine.result.id)).rejects.toBeInstanceOf(TenantDenied);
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

  it("cancels queued and claimed work for the seat that queued it, and the worker's lease is gone", async () => {
    const t = await queue(), c = await claimed();
    await expect(raw("assistant", "agent.task.cancel", t.id)).rejects.toBeInstanceOf(TenantDenied);
    await match(chief().cancel(t.id), { status: "cancelled", attempt: 0 }); await match(chief().cancel(c.task.id), { status: "cancelled" });
    await lost(worker().complete(c)); await expectErr(worker().claim(t.id, LEASE), "Conflict", "task_not_claimable");
    const own = await worker().queue(uid(), "inquiry_followup_run", { runId: uid() });
    await expect(chief().cancel(own.id)).rejects.toBeInstanceOf(TenantDenied);
  });

  it("delegates only booking and order replies, about this tenant's records, for a member", async () => {
    const foreign = uid(), at = w.clk.clock.now();
    await w.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,created_at,updated_at) VALUES ($1,$2,'Other',$3,$3)", [w.b, foreign, at]);
    const q = (s: Seat, type: AgentTaskType, input: Record<string, string>, by: string | null = null) => () => seat(s).queue(uid(), type, input, by);
    await expectAll([
      q("assistant", "booking_reply", { contactId }), q("chief_of_staff", "inquiry_followup_run", { runId: uid() }),
      q("chief_of_staff", "booking_reply", { contactId: foreign }), q("chief_of_staff", "booking_reply", { contactId, bookingId: uid() }),
      q("chief_of_staff", "order_reply", { contactId, connectionId: uid(), orderId: "1001" }),
      q("chief_of_staff", "booking_reply", { contactId }, w.ownerB), q("front_desk", "booking_reply", { contactId }),
    ], TenantDenied);
    await expectAll([q("chief_of_staff", "booking_reply", { contactId, note: "Call Mira" }), q("chief_of_staff", "booking_reply", {})], ValidationFailed);
    const conn = uid();
    await w.exec("INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,"
      + "last_checked_at,created_at,updated_at) SELECT $1,$2,'native','shopify','1','task.myshopify.com','Shop','active',id,$4,$4,$4"
      + " FROM tenant_members WHERE tenant_id=$1 AND user_id=$3",
    [w.a, conn, w.owner, at]);
    await match(chief().queue(uid(), "order_reply", { contactId, connectionId: conn, orderId: "1001" }, w.staff),
      { seat: "assistant", status: "queued", requestedBy: seatActorId(w.a, "chief_of_staff"), onBehalfOf: w.staff });
  });

  it("keeps a task inside its tenant and refuses every move the state machine does not name, for raw SQL too", async () => {
    const c = await claimed(), { id } = c.task;
    await expect(seat("assistant", w.b).complete(c)).rejects.toBeInstanceOf(TenantDenied);
    expect((await w.runB("SELECT 1 FROM agent_tasks")).rowCount).toBe(0);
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
    await expect(w.runA("INSERT INTO agent_tasks (tenant_id,id,seat,task_type,input,requested_by,next_attempt_at,created_at,updated_at)"
      + " VALUES ($1,$2,'sales','booking_reply','{}',$2,now(),now(),now())", [w.a, uid()])).rejects.toMatchObject({ constraint: "agent_tasks_seat_type" });
  });
});
