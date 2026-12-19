// M3b approval record (A-2..A-11) under the runtime role: request, decide, run once, revoke, expiry, RLS.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Conflict, NotFound, TenantDenied, ValidationFailed } from "@zs/contracts";
import {
  ACTION_PERMISSIONS, approvalForAction, approvalHandlers, approvalPolicy, approvedDispatch,
  bookingHandlers, checkApproval, createDispatcher, directDispatch, memberAuthorize,
  resolveStoredApproval, type DispatchContext,
} from "../src/index.js";
import { HOUR, expectErr, mkCmd, openTwoTenant, seedBookable, waitForLock } from "./edge-helpers.js";

const START = Date.parse("2026-10-19T08:00:00.000Z");
let env: Awaited<ReturnType<typeof openTwoTenant>>, resId: string;
let owner: string, staff: string, hour = 1;
type Prop = { actionType: string; target: { type: string; id: string }; payload: Record<string, unknown> };

const o = () => env.session(owner), s = () => env.session(staff);
const next = () => new Date(START + hour++ * HOUR).toISOString();
const bk = (startsAt = next()): Prop => {
  const id = randomUUID();
  return { actionType: "booking.create", target: { type: "booking", id }, payload: { bookingId: id, resourceId: resId, startsAt } };
};
const req = (actor: string, summary = "Book", extra: Record<string, unknown> = {}, action: Prop = bk()) =>
  env.session(actor).requestApproval({ action, summary, ...extra }, randomUUID());
const apprOnly = (actor: string, id: string) =>
  directDispatch(env.deps(), env.a, actor, memberAuthorize(env.a, actor))(
    mkCmd(env.a, "approval.approve", "approval", id, { approvalId: id }));
const makeCtx = (actorId: string): DispatchContext => ({
  tenantId: env.a, actor: { id: actorId, tenantId: env.a }, db: env.database.db, clock: env.clk.clock,
  config: {}, generateId: randomUUID,
  resolveApproval: (tx, ref) => resolveStoredApproval(tx, env.a, ref.id, env.clk.clock.now),
});
const cnt = (sql: string, extra: unknown[] = []) => env.count(sql, [env.a, ...extra]);
const actCnt = (id: string) => cnt("SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND approval_reference->>'id'=$2", [id]);

async function afterLockWait(id: string, work: () => Promise<unknown>) {
  let rel!: () => void, locked!: (p: number) => void;
  const relP = new Promise<void>((r) => { rel = r; }), pidP = new Promise<number>((r) => { locked = r; });
  const holder = env.service(async (tx) => {
    const q = "SELECT pg_backend_pid() AS pid FROM approvals WHERE tenant_id=$1 AND id=$2 FOR UPDATE";
    locked((await tx.query<{ pid: number }>(q, [env.a, id])).rows[0]!.pid);
    await relP; throw new Error("rolled back");
  }).catch(() => undefined);
  try {
    const out = work().then((v) => v, (e: unknown) => e);
    await waitForLock(env.database.pool, await pidP);
    env.clk.now = START + 5 * 60_000; rel(); await holder; return await out;
  } finally { rel(); await holder; }
}

beforeAll(async () => {
  env = await openTwoTenant(START);
  ({ resourceId: resId } = await seedBookable(env.service, env.a, START, { start: 0, end: 1440, horizon: 20160, withPage: false }));
  owner = (await env.addMember(env.a, "owner")).userId; staff = (await env.addMember(env.a, "staff")).userId;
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
    expect(await cnt("SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='approval.requested'")).toBeGreaterThan(0);
    const k = randomUUID(), a2 = bk(), f = await s().requestApproval({ action: a2, summary: "One" }, k);
    env.clk.add(60_000);
    expect(await s().requestApproval({ action: a2, summary: "One" }, k)).toEqual(f);
    await expectErr(s().requestApproval({ action: bk(), summary: "Two" }, k), "IdempotencyConflict");

    for (const t of [
      "approval.approve", "approval.request", "booking.public_request", "booking.self_cancel",
      "booking.self_reschedule", "booking.confirmation_send", "calendar.google.connect", "wallet.topup.create", "nope.never",
    ]) await expect(req(owner, "x", {}, { ...bk(), actionType: t })).rejects.toBeInstanceOf(ValidationFailed);
    const inv: Prop = { actionType: "member.invite", target: { type: "member", id: randomUUID() }, payload: {} };
    await expect(req(staff, "x", {}, inv)).rejects.toBeInstanceOf(TenantDenied);
    await expect(req(randomUUID(), "x")).rejects.toBeInstanceOf(TenantDenied);
    expect(approvalPolicy("calendar.google.connect", ACTION_PERMISSIONS)).toBeNull();
    expect(approvalPolicy("calendar.google.disconnect", ACTION_PERMISSIONS)).toEqual({ request: "publish", required: false });
    const cid = randomUUID(), gAct: Prop = {
      actionType: "calendar.google.connect", target: { type: "calendar_connection", id: cid },
      payload: { connectionId: cid, resourceId: resId, accountEmail: null, scope: "x", refreshTokenSealed: "zsg1.a.b.c" },
    };
    await expect(directDispatch(env.deps(), env.a, owner, async () => {})(mkCmd(env.a, "approval.request", "approval", randomUUID(),
      { approvalId: randomUUID(), action: gAct, summary: "Connect", expiresInMinutes: 60 }))).rejects.toBeInstanceOf(ValidationFailed);
    const d = createDispatcher({ ...approvalHandlers }), ctx = makeCtx(owner);
    for (const actionType of ["site.create", "site.release.publish", "site.release.activate"]) {
      const sa: Prop = { actionType, target: { type: "site", id: randomUUID() }, payload: {} }, aid = randomUUID();
      await expect(req(owner, "Publish", {}, sa)).rejects.toBeInstanceOf(ValidationFailed);
      await expect(d(ctx, { actionType: "approval.request", target: { type: "approval", id: aid }, idempotencyKey: randomUUID(),
        payload: { approvalId: aid, action: sa, summary: "Publish", expiresInMinutes: 60 } })).rejects.toBeInstanceOf(ValidationFailed);
    }
    expect(await cnt("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1 AND action_type='calendar.google.connect'")).toBe(0);
    expect(await cnt("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1 AND action_type LIKE 'site.%'")).toBe(0);
    for (const b of [
      { expiresInMinutes: 0 }, { expiresInMinutes: 43_201 }, { summary: "" }, { summary: "x".repeat(501) }, { tenantId: env.a },
    ]) await expectErr(o().requestApproval({ action: bk(), summary: "x", ...b }, randomUUID()), "ValidationFailed");
  });

  it("runs approved action once, enforces roles/reject/binding, recovers failed run, reserves key", async () => {
    const act = bk(), r1 = (await req(staff, "Book", {}, act)).result, k1 = randomUUID();
    const appr = await o().approveApproval(r1.id, { note: "ok" }, k1);
    expect(appr.approval.result).toMatchObject({ status: "approved", standing: "approved", decidedBy: owner, decisionNote: "ok" });
    expect(appr.execution.result).toMatchObject({ id: act.target.id, resourceId: resId, status: "confirmed" });
    const q = "SELECT actor_id,action_type,idempotency_key,approval_reference FROM actions WHERE tenant_id=$1 AND id=$2";
    expect((await env.rows(q, [env.a, appr.execution.actionId]))[0]).toEqual({
      actor_id: owner, action_type: "booking.create", idempotency_key: `approval:${r1.id}`,
      approval_reference: { tenantId: env.a, id: r1.id },
    });
    expect(await o().approveApproval(r1.id, { note: "ok" }, k1)).toEqual(appr);
    expect(await cnt("SELECT count(*) AS n FROM bookings WHERE tenant_id=$1 AND id=$2", [act.target.id])).toBe(1);
    const row = await o().getApproval(r1.id); expect(row.executedActionId).toBe(appr.execution.actionId);
    await expect(createDispatcher({ ...bookingHandlers })(makeCtx(owner), {
      actionType: row.actionType, target: row.target, payload: row.payload,
      approvalReference: { tenantId: env.a, id: row.id }, idempotencyKey: randomUUID(),
    })).rejects.toBeInstanceOf(Conflict);

    const p2 = (await req(staff)).result;
    await expect(s().approveApproval(p2.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    await expect(s().rejectApproval(p2.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    await expectErr(approvedDispatch(env.deps(), env.a, staff)(p2.id), "Conflict", "approval_not_approved");
    expect((await o().rejectApproval(p2.id, { note: "no" }, randomUUID())).result)
      .toMatchObject({ status: "rejected", decisionNote: "no" });
    await expectErr(o().approveApproval(p2.id, {}, randomUUID()), "Conflict", "approval_not_pending");
    await expectErr(approvedDispatch(env.deps(), env.a, owner)(p2.id), "Conflict", "approval_not_approved");
    expect(await actCnt(p2.id)).toBe(0);

    const other = (await env.addMember(env.a, "owner")).userId, p3 = (await req(staff)).result;
    await apprOnly(owner, p3.id);
    await expectErr(approvedDispatch(env.deps(), env.a, other)(p3.id), "BindingMismatch");
    await expect(approvedDispatch(env.deps(), env.a, owner)(p3.id)).resolves.toMatchObject({ result: { status: "confirmed" } });

    const startsAt = next(), r4 = (await req(staff, "Book", {}, bk(startsAt))).result, k4 = randomUUID();
    const taken = await o().createBooking({ resourceId: resId, startsAt }, randomUUID());
    await expectErr(o().approveApproval(r4.id, { note: "go" }, k4), "Conflict", "slot_unavailable");
    expect((await o().getApproval(r4.id)).status).toBe("approved");
    await env.service((tx) => tx.query("DELETE FROM bookings WHERE tenant_id=$1 AND id=$2", [env.a, taken.result.id]));
    await expectErr(env.session(other).approveApproval(r4.id, {}, randomUUID()), "Conflict", "approval_not_pending");
    await expect(s().approveApproval(r4.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    const retried = await o().approveApproval(r4.id, {}, randomUUID());
    expect(retried.approval.result).toMatchObject({ status: "approved", decidedBy: owner, decisionNote: "go" });
    expect(retried.execution.result).toMatchObject({ startsAt, status: "confirmed" });
    const evQ = "SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='approval.approved' AND payload->>'approvalId'=$2";
    expect(await cnt(evQ, [r4.id])).toBe(1);
    await expectErr(o().approveApproval(r4.id, {}, randomUUID()), "Conflict", "approval_not_pending");
    expect((await o().approveApproval(r4.id, { note: "go" }, k4)).execution).toEqual(retried.execution);

    const bogus: Prop = { actionType: "booking.create", target: { type: "booking", id: randomUUID() }, payload: { bogus: true } };
    const bid = (await req(staff, "x", {}, bogus)).result.id;
    await expect(o().approveApproval(bid, {}, randomUUID())).rejects.toBeInstanceOf(ValidationFailed);
    const p = (await req(staff)).result, rk = `approval:${p.id}`;
    for (const fn of [
      () => s().upsertContact({ displayName: "Ada" }, rk),
      () => s().createBooking({ resourceId: resId, startsAt: next() }, rk.toUpperCase()),
      () => s().requestApproval({ action: bk(), summary: "x" }, rk), () => s().revokeApproval(p.id, {}, rk),
      () => s().observeSource({ subject: { type: "booking_resource", id: resId }, source: "owner" }, rk),
      () => o().approveApproval(p.id, {}, rk),
    ]) await expectErr(fn(), "ValidationFailed");
    expect(await cnt("SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND idempotency_key ILIKE $2", [rk])).toBe(0);
    expect((await o().approveApproval(p.id, {}, randomUUID())).execution.result).toMatchObject({ status: "confirmed" });
  });
});

describe("expiry (A-3), revoke (A-8), policy (A-9), visibility (A-11) and table guards (A-2, A-4)", () => {
  it("expires against clock before decision, run and across lock waits", async () => {
    const r1 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    env.clk.now = START + 5 * 60_000 - 1; expect((await o().getApproval(r1.id)).standing).toBe("pending");
    env.clk.now = START + 5 * 60_000; expect((await o().getApproval(r1.id)).standing).toBe("expired");
    await expectErr(o().approveApproval(r1.id, {}, randomUUID()), "Conflict", "approval_expired");

    env.clk.now = START; const r2 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    await apprOnly(owner, r2.id); env.clk.now = START + 5 * 60_000;
    await expectErr(approvedDispatch(env.deps(), env.a, owner)(r2.id), "Conflict", "approval_expired");
    expect(await env.database.db.tenant(env.a, (tx) => checkApproval(tx, env.a, r2.id, env.clk.clock.now())))
      .toMatchObject({ kind: "stored", standing: "expired", binding: null });

    env.clk.now = START; const r3 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    await apprOnly(owner, r3.id);
    expect(await afterLockWait(r3.id, () => approvedDispatch(env.deps(), env.a, owner)(r3.id)))
      .toMatchObject({ code: "Conflict", details: { reason: "approval_expired" } });
    expect(await actCnt(r3.id)).toBe(0);
  });

  it.each(["approve", "reject"] as const)("%s reads post-lock clock, never steps back, stamps atomically", async (dec) => {
    const r1 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    const call = () => dec === "approve" ? o().approveApproval(r1.id, {}, randomUUID()) : o().rejectApproval(r1.id, {}, randomUUID());
    expect(await afterLockWait(r1.id, call)).toMatchObject({ code: "Conflict", details: { reason: "approval_expired" } });
    expect(await o().getApproval(r1.id)).toMatchObject({ status: "pending", standing: "expired", decidedAt: null });

    env.clk.now = START; const r2 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    let reads = 0; const back = { now: () => new Date(START + (reads++ === 0 ? 5 : 4) * 60_000) };
    const backDisp = directDispatch({ ...env.deps(), clock: back }, env.a, owner, memberAuthorize(env.a, owner));
    await expectErr(backDisp(mkCmd(env.a, `approval.${dec}`, "approval", r2.id, { approvalId: r2.id })), "Conflict", "approval_expired");
    expect(reads).toBeGreaterThan(1);
    expect(await o().getApproval(r2.id)).toMatchObject({ status: "pending", decidedAt: null });

    const r3 = (await req(staff, "Book", { expiresInMinutes: 5 })).result;
    let at = env.clk.now;
    const tickClk = { now: () => new Date((at += 60_000)) };
    const tick = directDispatch({ ...env.deps(), clock: tickClk }, env.a, owner, memberAuthorize(env.a, owner));
    const cmd = mkCmd(env.a, `approval.${dec}`, "approval", r3.id, { approvalId: r3.id }), out = await tick(cmd);
    const [st] = await env.rows<{ decided_at: Date; action_at: Date; event_at: Date }>(
      "SELECT a.decided_at,x.created_at AS action_at,o.created_at AS event_at FROM actions x"
      + " JOIN outbox o ON o.tenant_id=x.tenant_id AND o.action_id=x.id"
      + " JOIN approvals a ON a.tenant_id=x.tenant_id AND a.id::text=x.target->>'id' WHERE x.tenant_id=$1 AND x.id=$2",
      [env.a, out.actionId]);
    expect([st!.action_at, st!.event_at]).toEqual([st!.decided_at, st!.decided_at]);
    expect(out.result).toMatchObject({ decidedAt: st!.decided_at.toISOString() });
    expect(await tick(cmd)).toEqual(out);
    expect(await cnt("SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [cmd.idempotencyKey])).toBe(1);
  });

  it("handles revoke, direct lookup, race, required policy, visibility, paging, RLS and table guards", async () => {
    const r = (await req(staff)).result, { execution } = await o().approveApproval(r.id, {}, randomUUID());
    const chk = (aid: string) => env.database.db.tenant(env.a, (tx) => approvalForAction(tx, env.a, aid, env.clk.clock.now()));
    expect(await chk(execution.actionId)).toMatchObject({ kind: "stored", standing: "approved", binding: { actorId: owner } });
    expect((await o().revokeApproval(r.id, { note: "stop" }, randomUUID())).result)
      .toMatchObject({ status: "revoked", revokedBy: owner, revokeNote: "stop", decidedBy: owner });
    expect(await chk(execution.actionId)).toMatchObject({ kind: "stored", standing: "revoked", binding: null });
    const revQ = "SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='approval.revoked' AND payload->>'approvalId'=$2";
    expect(await cnt(revQ, [r.id])).toBe(1);
    const booked = await o().createBooking({ resourceId: resId, startsAt: next() }, randomUUID());
    const [ba] = await env.rows<{ id: string }>(
      "SELECT id FROM actions WHERE tenant_id=$1 AND result->>'id'=$2", [env.a, booked.result.id]);
    expect([await chk(ba!.id), await chk(randomUUID())]).toEqual([{ kind: "direct" }, null]);

    const other = (await env.addMember(env.a, "staff")).userId, mine = (await req(staff, "Mine")).result;
    await expect(env.session(other).revokeApproval(mine.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    expect((await s().revokeApproval(mine.id, {}, randomUUID())).result)
      .toMatchObject({ status: "revoked", revokedBy: staff, decidedBy: null });
    await expectErr(o().revokeApproval(mine.id, {}, randomUUID()), "Conflict", "approval_not_revocable");
    const ap = (await req(staff, "Appr")).result; await apprOnly(owner, ap.id);
    await expect(s().revokeApproval(ap.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);

    for (let i = 0; i < 4; i += 1) {
      const race = (await req(staff, "Race")).result; await apprOnly(owner, race.id);
      const [run, rev] = await Promise.allSettled([
        approvedDispatch(env.deps(), env.a, owner)(race.id), o().revokeApproval(race.id, {}, randomUUID()),
      ]);
      expect(rev.status).toBe("fulfilled");
      const ran = await actCnt(race.id);
      if (run.status === "fulfilled") expect(ran).toBe(1);
      else { expect(run.reason).toMatchObject({ code: "Conflict", details: { reason: "approval_not_approved" } }); expect(ran).toBe(0); }
    }
    const pol = { "booking.create": { request: "calendar" as const, required: true } }, act = bk(), aid = randomUUID();
    await expect(directDispatch(env.deps(), env.a, owner, memberAuthorize(env.a, owner, pol))(
      mkCmd(env.a, act.actionType, act.target.type, act.target.id, act.payload))).rejects.toBeInstanceOf(TenantDenied);
    await directDispatch(env.deps(), env.a, staff, memberAuthorize(env.a, staff, pol))(
      mkCmd(env.a, "approval.request", "approval", aid, { approvalId: aid, action: act, summary: "Need", expiresInMinutes: 60 }));
    await apprOnly(owner, aid);
    await expect(approvedDispatch(env.deps(), env.a, owner)(aid)).resolves.toMatchObject({ result: { status: "confirmed" } });

    const m2 = (await req(staff, "M")).result, th = (await req(other, "T")).result;
    const ids = async (ss: ReturnType<typeof o>) => (await ss.listApprovals({ limit: 100 })).items.map((i) => i.id);
    expect(await ids(o())).toEqual(expect.arrayContaining([m2.id, th.id]));
    expect(await ids(s())).toContain(m2.id); expect(await ids(s())).not.toContain(th.id);
    await expect(s().getApproval(th.id)).rejects.toBeInstanceOf(NotFound);
    await expect(approvedDispatch(env.deps(), env.a, staff)(th.id)).rejects.toBeInstanceOf(NotFound);
    expect((await o().listApprovals({ status: "pending", limit: 100 })).items.every((i) => i.status === "pending")).toBe(true);

    const b = env.session((await env.addMember(env.b, "owner")).userId, env.b), cr: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      env.clk.now = START + i * 1000; const bid = randomUUID();
      cr.push((await b.requestApproval({ action: { actionType: "booking.create", target: { type: "booking", id: bid },
        payload: { bookingId: bid } }, summary: `n${i}` }, randomUUID())).result.id);
    }
    const p1 = await b.listApprovals({ limit: 2 }), p2 = await b.listApprovals({ limit: 2, cursor: p1.nextCursor! });
    expect([p1.items.map((i) => i.id), p2.items.map((i) => i.id), p2.nextCursor]).toEqual([[cr[2], cr[1]], [cr[0]], null]);
    await expect(b.getApproval(m2.id)).rejects.toBeInstanceOf(NotFound);
    await expect(b.approveApproval(m2.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    await expect(b.revokeApproval(m2.id, {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    expect((await b.listApprovals({ limit: 100 })).items.map((i) => i.id)).not.toContain(m2.id);
    expect((await env.runB("UPDATE approvals SET status='approved' WHERE id=$1", [m2.id])).rowCount).toBe(0);
    await expect(env.session(owner, env.b).getApproval(m2.id)).rejects.toBeInstanceOf(TenantDenied);

    const p = (await req(staff, "P")).result.id, ap2 = (await req(staff, "A")).result.id, rj = (await req(staff, "R")).result.id;
    await apprOnly(owner, ap2); await o().rejectApproval(rj, {}, randomUUID());
    for (const set of ["payload='{}'", "action_type='member.invite'", "expires_at=expires_at+interval '1 year'"]) {
      await expect(env.runA(`UPDATE approvals SET ${set} WHERE id=$1`, [p])).rejects.toMatchObject({ code: "42501" });
    }
    await expect(env.runA("DELETE FROM approvals WHERE id=$1", [p])).rejects.toMatchObject({ code: "42501" });
    const bad: [string, unknown[]][] = [
      ["status='pending',decided_by=NULL,decided_at=NULL", [rj]], ["status='approved'", [rj]], ["revoke_note='x'", [rj]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decision_note='x'", [p, owner]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decided_by=$2,decided_at=now()", [p, owner]],
      ["status='revoked',revoked_by=$2,revoked_at=now(),decided_by=NULL,decided_at=NULL", [ap2, owner]],
    ];
    for (const id of [p, ap2]) {
      for (const s2 of ["revoked_by=$2", "revoked_at=now()", "revoke_note='x'", "revoked_by=$2,revoked_at=now()",
        "status='revoked',revoked_by=$2", "status='revoked',revoked_at=now()"]) {
        bad.push([s2, s2.includes("$2") ? [id, owner] : [id]]);
      }
    }
    for (const [set, pr] of bad) {
      await expect(env.runA(`UPDATE approvals SET ${set} WHERE id=$1`, pr)).rejects.toMatchObject({ code: "23514" });
    }
    const okRev = "UPDATE approvals SET status='revoked',revoked_by=$2,revoked_at=now() WHERE id=$1";
    expect((await env.runA(okRev, [p, owner])).rowCount).toBe(1);
    const ins = "INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,"
      + "requested_by,requested_at,expires_at,status) VALUES ($1,$2,'booking.create','booking',$2,'{}','x',$2,$3,$4,$5)";
    for (const [end, st] of [[new Date(START), "pending"], [new Date(START + 1000), "approved"]] as const) {
      await expect(env.service((tx) => tx.query(ins, [env.a, randomUUID(), new Date(START), end, st])))
        .rejects.toMatchObject({ code: "23514" });
    }
    expect(Object.keys(approvalHandlers).sort()).toEqual(["approval.approve", "approval.reject", "approval.request", "approval.revoke"]);
  });
});
