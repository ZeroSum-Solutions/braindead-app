import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Conflict, NotFound, TenantDenied, ValidationFailed } from "@zs/contracts";
import {
  ACTION_PERMISSIONS, approvalForAction, approvalHandlers, approvalPolicy, approvedDispatch, bookingHandlers, checkApproval,
  createDispatcher, directDispatch, memberAuthorize, resolveStoredApproval, type DispatchContext,
} from "../src/index.js";
import { HOUR, eq, expectAll, expectErr, holdLock, match, mkCmd, openTwoTenant, seedBookable, uid, waitForLock } from "./edge-helpers.js";

const START = Date.parse("2026-10-19T08:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>, resId: string, owner: string, staff: string, ownerB: string, hour = 1;
type Prop = { actionType: string; target: { type: string; id: string }; payload: Record<string, unknown> };
const o = () => env.session(owner), s = () => env.session(staff), ob = () => env.session(ownerB, env.b);
const next = () => new Date(START + hour++ * HOUR).toISOString();
const bk = (startsAt = next()): Prop => {
  const id = uid();
  return { actionType: "booking.create", target: { type: "booking", id }, payload: { bookingId: id, resourceId: resId, startsAt } };
};
const req = (actor: string, summary = "Book", extra: Record<string, unknown> = {}, action: Prop = bk()) =>
  env.session(actor).requestApproval({ action, summary, ...extra }, uid());
const apprOnly = (actor: string, id: string) => directDispatch(env.deps(), env.a, actor, memberAuthorize(env.a, actor))(
  mkCmd(env.a, "approval.approve", "approval", id, { approvalId: id }));
const makeCtx = (actorId: string): DispatchContext => ({
  tenantId: env.a, actor: { id: actorId, tenantId: env.a }, db: env.database.db, clock: env.clk.clock, config: {},
  generateId: uid, resolveApproval: (tx, ref) => resolveStoredApproval(tx, env.a, ref.id, env.clk.clock.now),
});
const actCnt = (id: string) => env.cnt("actions", "tenant_id=$1 AND approval_reference->>'id'=$2", [env.a, id]);
const runAppr = (actor: string, id: string) => approvedDispatch(env.deps(), env.a, actor)(id);

async function afterLockWait(id: string, work: () => Promise<unknown>) {
  const lock = await holdLock(env.service, "SELECT 1 FROM approvals WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [env.a, id]);
  try {
    const out = work().then((v) => v, (e: unknown) => e);
    await waitForLock(env.database.pool, lock.pid);
    env.clk.now = START + 5 * 60_000; lock.release(); await lock.done; return await out;
  } finally { lock.release(); await lock.done; }
}

beforeAll(async () => {
  env = await openTwoTenant(START);
  ({ resourceId: resId } = await seedBookable(env.service, env.a, START, { start: 0, end: 1440, horizon: 20160, withPage: false }));
  const m = await env.members(); owner = m.owner.userId; staff = m.staff.userId; ownerB = m.ownerB.userId;
});
afterAll(() => env?.close());
beforeEach(() => { env.clk.now = START; });

describe("request, approve and run (A-5..A-7)", () => {
  it("records pending approval, replays, conflicts and refuses disallowed or bounded proposals", async () => {
    const act = bk(), out = await req(staff, "Book Ada at 9", {}, act);
    expect(out.result).toMatchObject({
      tenantId: env.a, actionType: "booking.create", target: { tenantId: env.a, ...act.target }, payload: act.payload,
      status: "pending", standing: "pending", requestedBy: staff, requestedAt: new Date(START).toISOString(),
      expiresAt: new Date(START + 10_080 * 60_000).toISOString(), decidedBy: null, executedActionId: null,
    });
    expect(await env.cnt("outbox", "tenant_id=$1 AND event_type='approval.requested'", [env.a])).toBeGreaterThan(0);
    const k = uid(), a2 = bk(), f = await s().requestApproval({ action: a2, summary: "One" }, k);
    env.clk.add(60_000);
    expect(await s().requestApproval({ action: a2, summary: "One" }, k)).toEqual(f);
    await expectErr(s().requestApproval({ action: bk(), summary: "Two" }, k), "IdempotencyConflict");
    await expectAll([
      "approval.approve", "approval.request", "booking.public_request", "booking.self_cancel", "booking.self_reschedule",
      "booking.confirmation_send", "calendar.google.connect", "wallet.topup.create", "nope.never",
    ].map((t) => () => req(owner, "x", {}, { ...bk(), actionType: t })), ValidationFailed);
    await expectAll([
      () => req(staff, "x", {}, { actionType: "member.invite", target: { type: "member", id: uid() }, payload: {} }),
      () => req(uid(), "x"),
    ], TenantDenied);
    expect([approvalPolicy("calendar.google.connect", ACTION_PERMISSIONS),
      approvalPolicy("calendar.google.disconnect", ACTION_PERMISSIONS)]).toEqual([null, { request: "publish", required: false }]);
    const cid = uid(), gAct: Prop = {
      actionType: "calendar.google.connect", target: { type: "calendar_connection", id: cid },
      payload: { connectionId: cid, resourceId: resId, accountEmail: null, scope: "x", refreshTokenSealed: "zsg1.a.b.c" },
    };
    const d = createDispatcher({ ...approvalHandlers }), ctx = makeCtx(owner);
    await expectAll([
      () => directDispatch(env.deps(), env.a, owner, async () => {})(mkCmd(env.a, "approval.request", "approval", uid(),
        { approvalId: uid(), action: gAct, summary: "Connect", expiresInMinutes: 60 })),
      ...["site.create", "site.release.publish", "site.release.activate"].flatMap((actionType) => {
        const sa: Prop = { actionType, target: { type: "site", id: uid() }, payload: {} }, aid = uid();
        return [
          () => req(owner, "Publish", {}, sa),
          () => d(ctx, { actionType: "approval.request", target: { type: "approval", id: aid }, idempotencyKey: uid(),
            payload: { approvalId: aid, action: sa, summary: "Publish", expiresInMinutes: 60 } }),
        ];
      }),
    ], ValidationFailed);
    await expectAll([{ expiresInMinutes: 0 }, { expiresInMinutes: 43_201 }, { summary: "" }, { summary: "x".repeat(501) },
      { tenantId: env.a }].map((b) => () => o().requestApproval({ action: bk(), summary: "x", ...b }, uid())), "ValidationFailed");
    expect([await env.cnt("approvals", "tenant_id=$1 AND action_type='calendar.google.connect'", [env.a]),
      await env.cnt("approvals", "tenant_id=$1 AND action_type LIKE 'site.%'", [env.a])]).toEqual([0, 0]);
  });

  it("runs approved action once, enforces roles/reject/binding, recovers failed run, reserves key", async () => {
    const act = bk(), r1 = (await req(staff, "Book", {}, act)).result, k1 = uid();
    const appr = await o().approveApproval(r1.id, { note: "ok" }, k1);
    expect(appr.approval.result).toMatchObject({ status: "approved", standing: "approved", decidedBy: owner, decisionNote: "ok" });
    expect(appr.execution.result).toMatchObject({ id: act.target.id, resourceId: resId, status: "confirmed" });
    expect(await env.one("SELECT actor_id,action_type,idempotency_key,approval_reference FROM actions WHERE tenant_id=$1 AND id=$2",
      [env.a, appr.execution.actionId])).toEqual({
      actor_id: owner, action_type: "booking.create", idempotency_key: `approval:${r1.id}`,
      approval_reference: { tenantId: env.a, id: r1.id },
    });
    expect([await o().approveApproval(r1.id, { note: "ok" }, k1),
      await env.cnt("bookings", "tenant_id=$1 AND id=$2", [env.a, act.target.id])]).toEqual([appr, 1]);
    const row = await o().getApproval(r1.id); expect(row.executedActionId).toBe(appr.execution.actionId);
    await expect(createDispatcher({ ...bookingHandlers })(makeCtx(owner), {
      actionType: row.actionType, target: row.target, payload: row.payload,
      approvalReference: { tenantId: env.a, id: row.id }, idempotencyKey: uid(),
    })).rejects.toBeInstanceOf(Conflict);
    const p2 = (await req(staff)).result;
    await expectAll([() => s().approveApproval(p2.id, {}, uid()), () => s().rejectApproval(p2.id, {}, uid())], TenantDenied);
    await expectErr(runAppr(staff, p2.id), "Conflict", "approval_not_approved");
    await match((await o().rejectApproval(p2.id, { note: "no" }, uid())).result, { status: "rejected", decisionNote: "no" });
    await expectErr(o().approveApproval(p2.id, {}, uid()), "Conflict", "approval_not_pending");
    await expectErr(runAppr(owner, p2.id), "Conflict", "approval_not_approved");
    expect(await actCnt(p2.id)).toBe(0);
    const other = (await env.addMember(env.a, "owner")).userId, p3 = (await req(staff)).result;
    await apprOnly(owner, p3.id);
    await expectErr(runAppr(other, p3.id), "BindingMismatch");
    await match(runAppr(owner, p3.id), { result: { status: "confirmed" } });
    const startsAt = next(), r4 = (await req(staff, "Book", {}, bk(startsAt))).result, k4 = uid();
    const taken = await o().createBooking({ resourceId: resId, startsAt }, uid());
    await expectErr(o().approveApproval(r4.id, { note: "go" }, k4), "Conflict", "slot_unavailable");
    expect((await o().getApproval(r4.id)).status).toBe("approved");
    await env.service((tx) => tx.query("DELETE FROM bookings WHERE tenant_id=$1 AND id=$2", [env.a, taken.result.id]));
    await expectErr(env.session(other).approveApproval(r4.id, {}, uid()), "Conflict", "approval_not_pending");
    await expect(s().approveApproval(r4.id, {}, uid())).rejects.toBeInstanceOf(TenantDenied);
    const retried = await o().approveApproval(r4.id, {}, uid());
    expect(retried.approval.result).toMatchObject({ status: "approved", decidedBy: owner, decisionNote: "go" });
    expect(retried.execution.result).toMatchObject({ startsAt, status: "confirmed" });
    await eq(env.cnt("outbox", "tenant_id=$1 AND event_type='approval.approved' AND payload->>'approvalId'=$2", [env.a, r4.id]), 1);
    await expectErr(o().approveApproval(r4.id, {}, uid()), "Conflict", "approval_not_pending");
    expect((await o().approveApproval(r4.id, { note: "go" }, k4)).execution).toEqual(retried.execution);
    const bogus: Prop = { actionType: "booking.create", target: { type: "booking", id: uid() }, payload: { bogus: true } };
    const bid = (await req(staff, "x", {}, bogus)).result.id;
    await expect(o().approveApproval(bid, {}, uid())).rejects.toBeInstanceOf(ValidationFailed);
    const p = (await req(staff)).result, rk = `approval:${p.id}`;
    await expectAll([
      () => s().upsertContact({ displayName: "Ada" }, rk),
      () => s().createBooking({ resourceId: resId, startsAt: next() }, rk.toUpperCase()),
      () => s().requestApproval({ action: bk(), summary: "x" }, rk), () => s().revokeApproval(p.id, {}, rk),
      () => s().observeSource({ subject: { type: "booking_resource", id: resId }, source: "owner" }, rk),
      () => o().approveApproval(p.id, {}, rk),
    ], "ValidationFailed");
    expect(await env.cnt("actions", "tenant_id=$1 AND idempotency_key ILIKE $2", [env.a, rk])).toBe(0);
    await match((await o().approveApproval(p.id, {}, uid())).execution.result, { status: "confirmed" });
  });
});

describe("expiry (A-3), revoke (A-8), policy (A-9), visibility (A-11) and table guards (A-2, A-4)", () => {
  it("expires against clock before decision, run and across lock waits", async () => {
    const r1 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    env.clk.now = START + 5 * 60_000 - 1; expect((await o().getApproval(r1.id)).standing).toBe("pending");
    env.clk.now = START + 5 * 60_000; expect((await o().getApproval(r1.id)).standing).toBe("expired");
    await expectErr(o().approveApproval(r1.id, {}, uid()), "Conflict", "approval_expired");
    env.clk.now = START; const r2 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    await apprOnly(owner, r2.id); env.clk.now = START + 5 * 60_000;
    await expectErr(runAppr(owner, r2.id), "Conflict", "approval_expired");
    await match(env.database.db.tenant(env.a, (tx) => checkApproval(tx, env.a, r2.id, env.clk.clock.now())),
      { kind: "stored", standing: "expired", binding: null });
    env.clk.now = START; const r3 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    await apprOnly(owner, r3.id);
    await match(afterLockWait(r3.id, () => runAppr(owner, r3.id)), { code: "Conflict", details: { reason: "approval_expired" } });
    expect(await actCnt(r3.id)).toBe(0);
  });

  it.each(["approve", "reject"] as const)("%s reads post-lock clock, never steps back, stamps atomically", async (dec) => {
    const r1 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    const call = () => dec === "approve" ? o().approveApproval(r1.id, {}, uid()) : o().rejectApproval(r1.id, {}, uid());
    await match(afterLockWait(r1.id, call), { code: "Conflict", details: { reason: "approval_expired" } });
    await match(o().getApproval(r1.id), { status: "pending", standing: "expired", decidedAt: null });
    env.clk.now = START; const r2 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    let reads = 0; const back = { now: () => new Date(START + (reads++ === 0 ? 5 : 4) * 60_000) };
    const backDisp = directDispatch({ ...env.deps(), clock: back }, env.a, owner, memberAuthorize(env.a, owner));
    await expectErr(backDisp(mkCmd(env.a, `approval.${dec}`, "approval", r2.id, { approvalId: r2.id })), "Conflict", "approval_expired");
    expect(reads).toBeGreaterThan(1);
    await match(o().getApproval(r2.id), { status: "pending", decidedAt: null });
    const r3 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    let at = env.clk.now;
    const tick = directDispatch({ ...env.deps(), clock: { now: () => new Date((at += 60_000)) } }, env.a, owner,
      memberAuthorize(env.a, owner));
    const cmd = mkCmd(env.a, `approval.${dec}`, "approval", r3.id, { approvalId: r3.id }), out = await tick(cmd);
    const st = await env.one<{ decided_at: Date; action_at: Date; event_at: Date }>(
      "SELECT a.decided_at,x.created_at AS action_at,o.created_at AS event_at FROM actions x"
      + " JOIN outbox o ON o.tenant_id=x.tenant_id AND o.action_id=x.id"
      + " JOIN approvals a ON a.tenant_id=x.tenant_id AND a.id::text=x.target->>'id' WHERE x.tenant_id=$1 AND x.id=$2",
      [env.a, out.actionId]);
    expect([st.action_at, st.event_at, await tick(cmd),
      await env.cnt("actions", "tenant_id=$1 AND idempotency_key=$2", [env.a, cmd.idempotencyKey])])
      .toEqual([st.decided_at, st.decided_at, out, 1]);
    expect(out.result).toMatchObject({ decidedAt: st.decided_at.toISOString() });
  });

  it("handles revoke, direct lookup, race, required policy, visibility, paging, RLS and table guards", async () => {
    const r = (await req(staff)).result, { execution } = await o().approveApproval(r.id, {}, uid());
    const chk = (aid: string) => env.database.db.tenant(env.a, (tx) => approvalForAction(tx, env.a, aid, env.clk.clock.now()));
    await match(chk(execution.actionId), { kind: "stored", standing: "approved", binding: { actorId: owner } });
    await match((await o().revokeApproval(r.id, { note: "stop" }, uid())).result,
      { status: "revoked", revokedBy: owner, revokeNote: "stop", decidedBy: owner });
    await match(chk(execution.actionId), { kind: "stored", standing: "revoked", binding: null });
    expect(await env.cnt("outbox", "tenant_id=$1 AND event_type='approval.revoked' AND payload->>'approvalId'=$2", [env.a, r.id])).toBe(1);
    const booked = await o().createBooking({ resourceId: resId, startsAt: next() }, uid());
    const ba = await env.one<{ id: string }>("SELECT id FROM actions WHERE tenant_id=$1 AND result->>'id'=$2", [env.a, booked.result.id]);
    expect([await chk(ba.id), await chk(uid())]).toEqual([{ kind: "direct" }, null]);
    const other = (await env.addMember(env.a, "staff")).userId, mine = (await req(staff, "Mine")).result;
    await expect(env.session(other).revokeApproval(mine.id, {}, uid())).rejects.toBeInstanceOf(TenantDenied);
    await match((await s().revokeApproval(mine.id, {}, uid())).result, { status: "revoked", revokedBy: staff, decidedBy: null });
    await expectErr(o().revokeApproval(mine.id, {}, uid()), "Conflict", "approval_not_revocable");
    const ap = (await req(staff, "Appr")).result; await apprOnly(owner, ap.id);
    await expect(s().revokeApproval(ap.id, {}, uid())).rejects.toBeInstanceOf(TenantDenied);
    for (let i = 0; i < 4; i += 1) {
      const race = (await req(staff, "Race")).result; await apprOnly(owner, race.id);
      const [run, rev] = await Promise.allSettled([runAppr(owner, race.id), o().revokeApproval(race.id, {}, uid())]);
      expect(rev.status).toBe("fulfilled");
      const ran = await actCnt(race.id);
      if (run.status === "fulfilled") expect(ran).toBe(1);
      else { expect(run.reason).toMatchObject({ code: "Conflict", details: { reason: "approval_not_approved" } }); expect(ran).toBe(0); }
    }
    const pol = { "booking.create": { request: "calendar" as const, required: true } }, act = bk(), aid = uid();
    await expect(directDispatch(env.deps(), env.a, owner, memberAuthorize(env.a, owner, pol))(
      mkCmd(env.a, act.actionType, act.target.type, act.target.id, act.payload))).rejects.toBeInstanceOf(TenantDenied);
    await directDispatch(env.deps(), env.a, staff, memberAuthorize(env.a, staff, pol))(
      mkCmd(env.a, "approval.request", "approval", aid, { approvalId: aid, action: act, summary: "Need", expiresInMinutes: 60 }));
    await apprOnly(owner, aid);
    await match(runAppr(owner, aid), { result: { status: "confirmed" } });
    const m2 = (await req(staff, "M")).result, th = (await req(other, "T")).result;
    const ids = async (ss: ReturnType<typeof o>) => (await ss.listApprovals({ limit: 100 })).items.map((i) => i.id);
    expect(await ids(o())).toEqual(expect.arrayContaining([m2.id, th.id]));
    expect([(await ids(s())).includes(m2.id), (await ids(s())).includes(th.id)]).toEqual([true, false]);
    await expectAll([() => s().getApproval(th.id), () => runAppr(staff, th.id)], NotFound);
    expect((await o().listApprovals({ status: "pending", limit: 100 })).items.every((i) => i.status === "pending")).toBe(true);
    const b = ob(), cr: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      env.clk.now = START + i * 1000; const bid = uid();
      cr.push((await b.requestApproval({ action: { actionType: "booking.create", target: { type: "booking", id: bid },
        payload: { bookingId: bid } }, summary: `n${i}` }, uid())).result.id);
    }
    const p1 = await b.listApprovals({ limit: 2 }), p2 = await b.listApprovals({ limit: 2, cursor: p1.nextCursor! });
    expect([p1.items.map((i) => i.id), p2.items.map((i) => i.id), p2.nextCursor]).toEqual([[cr[2], cr[1]], [cr[0]], null]);
    await expect(b.getApproval(m2.id)).rejects.toBeInstanceOf(NotFound);
    await expectAll([() => b.approveApproval(m2.id, {}, uid()), () => b.revokeApproval(m2.id, {}, uid()),
      () => env.session(owner, env.b).getApproval(m2.id)], TenantDenied);
    expect([(await ids(b)).includes(m2.id), (await env.runB("UPDATE approvals SET status='approved' WHERE id=$1", [m2.id])).rowCount])
      .toEqual([false, 0]);
    const p = (await req(staff, "P")).result.id, ap2 = (await req(staff, "A")).result.id, rj = (await req(staff, "R")).result.id;
    await apprOnly(owner, ap2); await o().rejectApproval(rj, {}, uid());
    for (const q of ["UPDATE approvals SET payload='{}' WHERE id=$1", "UPDATE approvals SET action_type='member.invite' WHERE id=$1",
      "UPDATE approvals SET expires_at=expires_at+interval '1 year' WHERE id=$1", "DELETE FROM approvals WHERE id=$1"]) {
      await expect(env.runA(q, [p])).rejects.toMatchObject({ code: "42501" });
    }
    const bad: [string, unknown[]][] = [
      ["status='pending',decided_by=NULL,decided_at=NULL", [rj]], ["status='approved'", [rj]], ["revoke_note='x'", [rj]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decision_note='x'", [p, owner]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decided_by=$2,decided_at=now()", [p, owner]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decided_by=NULL,decided_at=NULL", [ap2, owner]],
      ...[p, ap2].flatMap((id) => ["revoked_by=$2", "revoked_at=now()", "revoke_note='x'", "revoked_by=$2,revoked_at=now()",
        "status='revoked',revoked_by=$2", "status='revoked',revoked_at=now()"]
        .map((s2): [string, unknown[]] => [s2, s2.includes("$2") ? [id, owner] : [id]])),
    ];
    for (const [set, pr] of bad) {
      await expect(env.runA(`UPDATE approvals SET ${set} WHERE id=$1`, pr)).rejects.toMatchObject({ code: "23514" });
    }
    expect((await env.runA("UPDATE approvals SET status='revoked',revoked_by=$2,revoked_at=now() WHERE id=$1", [p, owner])).rowCount)
      .toBe(1);
    const ins = "INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,"
      + "requested_by,requested_at,expires_at,status) VALUES ($1,$2,'booking.create','booking',$2,'{}','x',$2,$3,$4,$5)";
    for (const [end, st] of [[new Date(START), "pending"], [new Date(START + 1000), "approved"]] as const) {
      await expect(env.service((tx) => tx.query(ins, [env.a, uid(), new Date(START), end, st]))).rejects.toMatchObject({ code: "23514" });
    }
    expect(Object.keys(approvalHandlers).sort()).toEqual(["approval.approve", "approval.reject", "approval.request", "approval.revoke"]);
  });
});
