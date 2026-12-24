// approvals.md A-6, A-16: approving a send from the queue, by its approval ID, when the customer's address changed.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession, directDispatch, memberAuthorize } from "../src/index.js";
import { orderReplyApprovalId } from "../src/edge/ids.js";
import { mkCmd } from "./edge-helpers.js";
import { createTestEnv, type TestEnv } from "./kit.js";

let env: TestEnv, owner: string, staff: string, n = 0;
const uid = randomUUID, s = (actor = owner, db = env.database.db) => createSession({ ...env.deps(), db }, { tenantId: env.a, actorId: actor });
const address = () => `c${n += 1}-${uid().slice(0, 8)}@haldenrowe.example`;
type Prop = { id: string; status: string; destination: string | null; revoke_note: string | null; requested_by: string };
const props = (replyId: string) => env.rows<Prop>(`SELECT id,status,payload->>'destination' AS destination,revoke_note,requested_by
  FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY requested_at,id`, [env.a, replyId]);
const sent = async (replyId: string) => (await env.rows<{ to: string }>(`SELECT payload->>'destination' AS to FROM outbox
  WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2`, [env.a, replyId])).map((r) => r.to);
const move = (contactId: string, to: string | null) => (env.advance(60_000), env).setAddr(env.a, contactId, "normalized_email", to);
const draft = async () => {
  env.advance(60_000);
  const email = address(), contactId = (await s().upsertContact({ displayName: "Guest", email, phone: `+1555${1_000_000 + n}` }, uid())).result.contact.id;
  const replyId = (await s(staff).draftReply({ contactId, subject: "Your ring", body: "It is ready." }, uid())).result.id;
  return { email, contactId, replyId, approvalId: (await props(replyId))[0]!.id };
};
type Refusal = { code: string; details: { reason?: string; destination?: string | null; approvalId?: string } };
/** An owner's session where `step` runs once, between two transactions of a call: before the run of an approved
 *  request, or after that run was refused for its address and before the request is moved. */
const during = (when: "run" | "move", approvalId: string, step: () => Promise<unknown>) => {
  const db = env.database.db; let done = false;
  const once = async () => { if (!done) { done = true; await step(); } };
  return s(owner, { ...db, tenant: async (...a: Parameters<typeof db.tenant>) => {
    if (when === "run" && (await env.rows("SELECT 1 FROM approvals WHERE id=$1 AND status='approved'", [approvalId])).length) await once();
    try { return await db.tenant(...a); }
    catch (e) { if (when === "move" && (e as Refusal).details?.reason === "destination_changed") await once(); throw e; }
  } } as typeof db);
};
/** An owner's session where `step` runs just before its first statement that holds `sql`. */
const before = (sql: string, step: () => Promise<unknown>) => {
  const db = env.database.db; let done = false;
  return s(owner, { ...db, tenant: ((t, work, o) => db.tenant(t, (tx) => work(new Proxy(tx, {
    get: (target, p) => p !== "query" ? Reflect.get(target, p) : async (...q: Parameters<typeof tx.query>) => {
      if (!done && String(q[0]).includes(sql)) { done = true; await step(); }
      return target.query(...q);
    },
  })), o)) as typeof db.tenant } as typeof db);
};
const approveOnly = (approvalId: string) => directDispatch(env.deps(), env.a, owner, memberAuthorize(env.a, owner))(
  mkCmd(env.a, "approval.approve", "approval", approvalId, { approvalId }));
const rebind = (replyId: string, approvalId: string) => directDispatch(env.deps(), env.a, owner, memberAuthorize(env.a, owner))(
  mkCmd(env.a, "inbox.reply.rebind", "inbox_reply", replyId, { replyId, approvalId, nextApprovalId: uid() }));
const pending = async (replyId: string, who = owner) => (await s(who).listApprovals({ status: "pending", limit: 100 })).items.filter((i) => i.target.id === replyId);
const refused = (id: string, key: string = uid(), who = s()) => who.approveApproval(id, {}, key).then(
  () => { throw new Error("Expected a refusal"); }, (e: unknown) => e as Refusal);

beforeAll(async () => {
  env = await createTestEnv("2026-10-20T09:00:00.000Z");
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
});
afterAll(async () => { await env?.close(); });

describe("approving a send whose address changed (A-16)", () => {
  it("sends nothing, withdraws the stale request, queues the new address and replays the same answer", async () => {
    const d = await draft(), to = address(), key = uid();
    await move(d.contactId, to);
    const first = await refused(d.approvalId, key), next = first.details.approvalId!;
    expect(first).toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: to } });
    const after = [
      { id: d.approvalId, status: "revoked", destination: d.email, revoke_note: "destination_changed", requested_by: staff },
      { id: next, status: "pending", destination: to, revoke_note: null, requested_by: staff },
    ];
    expect([await props(d.replyId), await sent(d.replyId)]).toEqual([after, []]);
    expect(await pending(d.replyId)).toMatchObject([{ id: next, send: { destination: to, body: "It is ready." } }]);
    expect((await s().listApprovals({ status: "revoked" })).items.map((i) => i.id)).toEqual([d.approvalId]);
    // The same key gives the same answer; a fresh one, or another owner's, finds the old request decided.
    expect((await refused(d.approvalId, key)).details).toEqual(first.details);
    const other = (await env.addMember(env.a, "owner")).userId;
    for (const who of [s(), s(other)])
      expect(await refused(d.approvalId, uid(), who)).toMatchObject({ code: "Conflict", details: { reason: "approval_not_pending" } });
    expect(await refused(next, key)).toMatchObject({ code: "IdempotencyConflict" });
    expect([await props(d.replyId), await sent(d.replyId)]).toEqual([after, []]);
    const done = await s().approveApproval(next, {}, uid());
    expect([done.execution.result, await sent(d.replyId)]).toEqual([expect.objectContaining({ id: d.replyId, status: "approved" }), [to]]);
    expect((await refused(d.approvalId, key)).details).toEqual(first.details);
    expect(await sent(d.replyId)).toEqual([to]);
  });

  it("moves a request that was approved but whose run never happened, with any key of its decider", async () => {
    const d = await draft(), to = address(), other = (await env.addMember(env.a, "owner")).userId;
    await approveOnly(d.approvalId);
    await move(d.contactId, to);
    expect(await refused(d.approvalId, uid(), s(other))).toMatchObject({ details: { reason: "approval_not_pending" } });
    expect((await props(d.replyId)).map((p) => p.status)).toEqual(["approved"]);
    const key = uid(), first = await refused(d.approvalId, key);
    expect(first).toMatchObject({ details: { reason: "destination_changed", destination: to } });
    expect((await props(d.replyId)).map((p) => [p.status, p.destination])).toEqual([["revoked", d.email], ["pending", to]]);
    expect((await refused(d.approvalId, key)).details).toEqual(first.details);
  });

  it("withdraws and asks again in one step: a failure halfway changes nothing, and any key of its decider finishes", async () => {
    for (const same of [true, false]) {
      const d = await draft(), to = address(), key = uid();
      await move(d.contactId, to);
      const dies = before("INSERT INTO approvals", async () => { throw new Error("connection lost"); });
      await expect(dies.approveApproval(d.approvalId, {}, key)).rejects.toThrow("connection lost");
      expect(await props(d.replyId)).toMatchObject([{ status: "approved", revoke_note: null }]);
      const again = await refused(d.approvalId, same ? key : uid());
      expect(again.details).toMatchObject({ reason: "destination_changed", destination: to });
      expect((await props(d.replyId)).map((p) => [p.id, p.status])).toEqual([[d.approvalId, "revoked"], [again.details.approvalId, "pending"]]);
    }
  });

  it("asks for nothing when the reply was discarded or sent meanwhile, and never withdraws a send that ran", async () => {
    const gone = await draft();
    await move(gone.contactId, address());
    const discards = during("move", gone.approvalId, () => s(staff).discardReply(gone.replyId, {}, uid()));
    expect((await refused(gone.approvalId, uid(), discards)).details).toMatchObject({ reason: "not_draft", status: "discarded" });
    expect(await props(gone.replyId)).toMatchObject([{ status: "approved" }]);
    // An owner's discard withdraws the approval as well; the answer is still about the reply.
    const own = await draft();
    await move(own.contactId, address());
    const drops = during("move", own.approvalId, () => s().discardReply(own.replyId, {}, uid()));
    expect((await refused(own.approvalId, uid(), drops)).details).toMatchObject({ reason: "not_draft", status: "discarded" });
    expect(await props(own.replyId)).toMatchObject([{ status: "revoked" }]);

    // The address comes back and another call of the same owner sends to it before this one can move the request.
    const back = await draft();
    await move(back.contactId, address());
    const flips = during("move", back.approvalId, async () => {
      await move(back.contactId, back.email); await s().approveApproval(back.approvalId, {}, uid());
    });
    expect((await refused(back.approvalId, uid(), flips)).details).toMatchObject({ reason: "not_draft", status: "approved" });
    expect([await sent(back.replyId), await props(back.replyId)]).toEqual([[back.email], [expect.objectContaining({ status: "approved" })]]);
  });

  it("names the address the new request is bound to, also when the customer moves again", async () => {
    const d = await draft(), to = address(), key = uid();
    await move(d.contactId, address());
    const first = await refused(d.approvalId, key, during("move", d.approvalId, () => move(d.contactId, to)));
    expect(first.details).toMatchObject({ reason: "destination_changed", destination: to });
    await move(d.contactId, address());
    expect((await refused(d.approvalId, key)).details).toEqual(first.details);
    expect((await props(d.replyId)).map((p) => p.destination)).toEqual([d.email, to]);
  });

  it("moves nothing when the approval already names the current address, and sends if the address came back during the call", async () => {
    for (const decided of [false, true]) {
      const d = await draft();
      if (decided) await approveOnly(d.approvalId);
      const as = await props(d.replyId);
      await expect(rebind(d.replyId, d.approvalId)).rejects.toMatchObject({ code: "Conflict", details: { reason: "destination_unchanged" } });
      expect(await props(d.replyId)).toEqual(as);
    }
    const none = await draft();
    await move(none.contactId, null);
    await expect(rebind(none.replyId, (await refused(none.approvalId)).details.approvalId!)).rejects.toMatchObject({ details: { reason: "destination_unchanged" } });
    const back = await draft(), key = uid();
    await move(back.contactId, address());
    const done = await during("move", back.approvalId, () => move(back.contactId, back.email)).approveApproval(back.approvalId, {}, key);
    expect(done.execution.result).toMatchObject({ id: back.replyId, status: "approved" });
    expect(await s().approveApproval(back.approvalId, {}, key)).toEqual(done);
    expect([await sent(back.replyId), (await props(back.replyId)).map((p) => p.status)]).toEqual([[back.email], ["approved"]]);
  });

  it("tells a call that lost to another key that the request was decided, wherever it lost", async () => {
    for (const when of ["run", "move"] as const) {
      const d = await draft();
      await move(d.contactId, address());
      const lost = await refused(d.approvalId, uid(), during(when, d.approvalId, () => refused(d.approvalId)));
      expect(lost).toMatchObject({ code: "Conflict", details: { reason: "approval_not_pending" } });
      expect((await props(d.replyId)).map((p) => p.status)).toEqual(["revoked", "pending"]);
    }
  });

  it("gives a second call with the same key the same answer, wherever the first one finishes", async () => {
    for (const at of ["read", "run", "move"] as const) {
      const d = await draft(), key = uid(), first: Refusal[] = [];
      await approveOnly(d.approvalId); await move(d.contactId, address());
      const finish = async () => { first[0] = await refused(d.approvalId, key); };
      const second = await refused(d.approvalId, key, at === "read" ? before("FROM approvals a", finish) : during(at, d.approvalId, finish));
      expect([first[0]?.details.reason, second.details]).toEqual(["destination_changed", first[0]?.details]);
    }
  });

  it("keeps who asked and how long the request stays open, so its author can still withdraw it", async () => {
    const d = await draft();
    await s(staff).revokeApproval(d.approvalId, {}, uid());
    const short = (await s(staff).requestApproval({ summary: "Today only", expiresInMinutes: 60, action: { actionType: "inbox.reply.send",
      target: { type: "inbox_reply", id: d.replyId }, payload: { replyId: d.replyId } } }, uid())).result.id;
    await move(d.contactId, address());
    const next = (await refused(short)).details.approvalId!, at = env.clock.now();
    expect(await pending(d.replyId, staff)).toMatchObject([{ id: next, summary: "Today only",
      requester: { kind: "person", role: "staff" }, requestedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 3_600_000).toISOString() }]);
    await s(staff).discardReply(d.replyId, {}, uid());
    expect(await pending(d.replyId)).toEqual([]);
    // Waiting ten minutes for another call to let go of the reply takes nothing off the new request's time.
    const slow = await draft(), [was] = await pending(slow.replyId), span = Date.parse(was!.expiresAt) - Date.parse(was!.requestedAt);
    await move(slow.contactId, address());
    await refused(slow.approvalId, uid(), before("SELECT status FROM inbox_replies", async () => env.advance(600_000)));
    const now = env.clock.now().getTime();
    expect(await pending(slow.replyId)).toMatchObject([{ requestedAt: new Date(now).toISOString(), expiresAt: new Date(now + span).toISOString() }]);
  });

  it("is not confused by a key the caller also used to approve another reply in the Inbox", async () => {
    const [one, two] = [await draft(), await draft()], key = uid();
    await move(one.contactId, address()); await move(two.contactId, address());
    await expect(s().approveReply(one.replyId, {}, key)).rejects.toMatchObject({ details: { reason: "destination_changed" } });
    expect((await refused(two.approvalId, key)).details.reason).toBe("destination_changed");
    for (const d of [one, two]) expect((await props(d.replyId)).map((p) => p.status)).toEqual(["revoked", "pending"]);
  });

  it("refuses the key that moved one request for any other, also when it only retried a failed send", async () => {
    const [d, other, stuck] = [await draft(), await draft(), await draft()], key = uid();
    for (const x of [d, stuck]) { await approveOnly(x.approvalId); await move(x.contactId, address()); }
    const first = await refused(d.approvalId, key);
    for (const id of [first.details.approvalId!, other.approvalId, stuck.approvalId])
      expect(await refused(id, key)).toMatchObject({ code: "IdempotencyConflict" });
    expect(await Promise.all([d, other, stuck].map(async (x) => (await props(x.replyId)).map((p) => p.status))))
      .toEqual([["revoked", "pending"], ["pending"], ["approved"]]);
    expect((await refused(d.approvalId, key)).details).toEqual(first.details);
    expect((await Promise.all([d, other, stuck].map((x) => sent(x.replyId)))).flat()).toEqual([]);
  });

  it("only moves the send its approval names", async () => {
    const d = await draft(), other = await draft();
    const discard = (await s(staff).requestApproval({ summary: "Discard it", action: { actionType: "inbox.reply.discard",
      target: { type: "inbox_reply", id: d.replyId }, payload: { replyId: d.replyId } } }, uid())).result.id;
    for (const id of [other.approvalId, discard, uid()]) await expect(rebind(d.replyId, id)).rejects.toMatchObject({ code: "TenantDenied" });
    // A request for another action keeps its own refusal, and so does a send that was refused or withdrawn for something else.
    const revokes = during("run", discard, () => s().revokeApproval(discard, {}, uid()));
    expect((await refused(discard, uid(), revokes)).details.reason).toBe("approval_not_approved");
    await approveOnly(d.approvalId); await s(staff).discardReply(d.replyId, {}, uid());
    expect((await refused(d.approvalId)).details.reason).toBe("not_draft");
    expect((await props(d.replyId)).map((p) => p.status).sort()).toEqual(["approved", "revoked"]);
    const stop = during("run", other.approvalId, () => s().revokeApproval(other.approvalId, {}, uid()));
    expect((await refused(other.approvalId, uid(), stop)).details.reason).toBe("approval_not_approved");
  });

  it("never moves an order reply to another address (connections.md C-33), not even when the step is called by itself", async () => {
    const d = await draft();
    // What marks an order reply: its first proposal has this ID and names the address the order was placed from.
    await env.rows(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
      SELECT tenant_id,$3,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at FROM approvals
      WHERE tenant_id=$1 AND id=$2`, [env.a, d.approvalId, orderReplyApprovalId(env.a, d.replyId)]);
    for (const decided of [false, true]) {
      if (decided) { await move(d.contactId, d.email); await approveOnly(d.approvalId); }
      const as = await props(d.replyId);
      for (const to of [address(), null]) {
        await move(d.contactId, to);
        for (const call of [() => rebind(d.replyId, d.approvalId), () => s().approveApproval(d.approvalId, {}, uid())])
          await expect(call()).rejects.toMatchObject({ code: "Conflict", details: { reason: "order_reply_address" } });
      }
      expect([await props(d.replyId), await sent(d.replyId)]).toEqual([as, []]);
    }
  });

  it("makes one new request when the owner approves twice at once, with one key or two", async () => {
    for (let i = 0; i < 9; i += 1) {
      const d = await draft(), key = uid(), same = i % 3 === 0;
      if (i % 3 === 2) await approveOnly(d.approvalId); // Both calls run it, so they meet at the move itself.
      await move(d.contactId, address());
      const out = (await Promise.all([key, same ? key : uid()].map((k) => refused(d.approvalId, k)))).map((e) => e.details);
      const next = (await props(d.replyId)).find((p) => p.status === "pending")!.id, won = out.filter((e) => e.approvalId === next);
      expect(won).toHaveLength(same ? 2 : 1);
      for (const e of won) expect(e.reason).toBe("destination_changed");
      for (const e of out) if (!won.includes(e)) expect(e.reason).toBe("approval_not_pending");
      expect([(await props(d.replyId)).map((p) => p.status), await sent(d.replyId)]).toEqual([["revoked", "pending"], []]);
    }
  });

  it("queues the send again without an address when the customer has none left", async () => {
    const d = await draft();
    await move(d.contactId, null);
    expect((await refused(d.approvalId)).details).toMatchObject({ reason: "destination_changed", destination: null });
    expect((await props(d.replyId)).map((p) => [p.status, p.destination])).toEqual([["revoked", d.email], ["pending", null]]);
    // Approving that one cannot send and stays its decider's; once there is an address, approving again asks for it.
    const none = (await pending(d.replyId))[0]!.id, to = address();
    expect((await refused(none)).details.reason).toBe("no_email");
    expect(await pending(d.replyId)).toEqual([]);
    await move(d.contactId, to);
    const next = (await refused(none)).details;
    expect([next.reason, (await pending(d.replyId)).map((p) => [p.id, p.send?.destination])]).toEqual(["destination_changed", [[next.approvalId, to]]]);
    await s().approveApproval(next.approvalId!, {}, uid());
    expect(await sent(d.replyId)).toEqual([to]);
  });

  it("leaves an unchanged send, a staff caller and other refusals as they were", async () => {
    const d = await draft(), key = uid();
    await expect(s(staff).approveApproval(d.approvalId, {}, uid())).rejects.toMatchObject({ code: "TenantDenied" });
    // The step that moves a request belongs to this call alone: nobody can ask for it.
    await expect(s().requestApproval({ summary: "Move it", action: { actionType: "inbox.reply.rebind", target: { type: "inbox_reply",
      id: d.replyId }, payload: { replyId: d.replyId, approvalId: d.approvalId, nextApprovalId: uid() } } }, uid())).rejects.toThrow("cannot be approved");
    const ok = await s().approveApproval(d.approvalId, { note: "Fine" }, key);
    expect([ok.approval.result.decisionNote, await sent(d.replyId)]).toEqual(["Fine", [d.email]]);
    await move(d.contactId, address());
    // Already sent: a changed address does not reopen it, and the first key still replays the success.
    expect(await s().approveApproval(d.approvalId, { note: "Fine" }, key)).toEqual(ok);
    expect(await refused(d.approvalId)).toMatchObject({ details: { reason: "approval_not_pending" } });
    const gone = await draft();
    await s().discardReply(gone.replyId, {}, uid());
    expect(await refused(gone.approvalId)).toMatchObject({ details: { reason: "approval_not_pending" } });
    expect(await props(gone.replyId)).toHaveLength(1);
  });
});
