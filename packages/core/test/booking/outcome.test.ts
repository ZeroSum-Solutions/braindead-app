// booking.outcome.set (B-37..B-46) through session and dispatcher under runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflict } from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { createSession, type Session } from "../../src/index.js";
import { bookingRow, errOf, rejection, seedMember, seedResource, slotSeq } from "./harness.js";

const START = Date.parse("2026-10-23T09:00:00.000Z"), ms = (v: string) => Date.parse(v), nextStart = slotSeq();
let db: TestDatabase, fx: TwoTenantFixture;
let rid: string, ridB: string, owner: string, staff: string, ownerB: string, a: Session, b: Session;
const at = (i: string | number, uid = staff, tid = fx.a.tenantId): Session =>
  createSession({ db: db.db, clock: { now: () => new Date(typeof i === "number" ? i : ms(i)) }, generateId: randomUUID },
    { tenantId: tid, actorId: uid });
const book = async (s: Session = a, r = rid) => (await s.createBooking({ resourceId: r, startsAt: nextStart() }, randomUUID())).result;
const during = (bk: { startsAt: string }) => ms(bk.startsAt) + 30 * 60_000;
const row = (id: string) => bookingRow(fx.service, fx.a.tenantId, id);
const actions = async (bid: string) => (await fx.service((tx) => tx.query<{
  actor_id: string; payload: { outcome: string }; result: { outcome: string; changed: boolean };
}>("SELECT actor_id, payload, result FROM actions WHERE tenant_id=$1 AND action_type='booking.outcome.set' " +
  "AND target->>'id'=$2 ORDER BY created_at, id", [fx.a.tenantId, bid]))).rows;
const outbox = async (aid: string) => (await fx.service((tx) => tx.query<{ event_type: string; payload: Record<string, unknown> }>(
  "SELECT event_type, payload FROM outbox WHERE tenant_id=$1 AND action_id=$2 ORDER BY created_at, id", [fx.a.tenantId, aid]))).rows;
const sqlA = (stmt: string, p: unknown[]) => fx.a.run((tx) => tx.query(stmt, p));
const expectRej = async (p: Promise<unknown>, match: Record<string, unknown>) => expect(await rejection(p)).toMatchObject(match);

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  rid = (await seedResource(fx.service, fx.a.tenantId)).id; ridB = (await seedResource(fx.service, fx.b.tenantId)).id;
  owner = await seedMember(fx.service, fx.a.tenantId, "owner", new Date(START));
  staff = await seedMember(fx.service, fx.a.tenantId, "staff", new Date(START));
  ownerB = await seedMember(fx.service, fx.b.tenantId, "owner", new Date(START));
  a = at(START, staff); b = at(START, ownerB, fx.b.tenantId);
});
afterAll(async () => { await db?.close(); });

describe("booking.outcome.set (B-37..B-47)", () => {
  it("staff marks completed, owner marks no_show, reads omit outcome until set, clock enforces start bound", async () => {
    const bk = await book(), now = during(bk), rd = at(now), win = { from: bk.startsAt, to: bk.endsAt };
    expect((await rd.listBookings(win)).items.find((i) => i.id === bk.id)).not.toHaveProperty("outcome");
    const init = await rd.getBooking(bk.id);
    expect(init).not.toHaveProperty("outcome"); expect(init).not.toHaveProperty("outcomeAt");
    const done = await rd.setBookingOutcome(bk.id, { outcome: "completed" }, randomUUID());
    expect(done.result).toMatchObject({ booking: { id: bk.id, status: "confirmed", startsAt: bk.startsAt },
      outcome: "completed", outcomeAt: new Date(now).toISOString(), changed: true });
    expect(await row(bk.id)).toMatchObject({ status: "confirmed", outcome: "completed",
      outcome_set_by: staff, outcome_set_at: new Date(now) });
    expect((await fx.service((tx) => tx.query<{ action_type: string }>("SELECT action_type FROM actions WHERE tenant_id=$1 AND id=$2",
      [fx.a.tenantId, done.actionId]))).rows[0]!.action_type).toBe("booking.outcome.set");
    expect((await rd.listBookings(win)).items.find((i) => i.id === bk.id)).toMatchObject({ outcome: "completed" });
    expect(await rd.getBooking(bk.id)).toMatchObject({ outcome: "completed", outcomeAt: new Date(now).toISOString() });

    const b2 = await book(), d2 = await at(during(b2), owner).setBookingOutcome(b2.id, { outcome: "no_show" }, randomUUID());
    expect([d2.result, (await row(b2.id)).outcome_set_by]).toEqual([expect.objectContaining({ outcome: "no_show", changed: true }), owner]);

    const early = await book();
    await expectRej(at(ms(early.startsAt) - 1).setBookingOutcome(early.id, { outcome: "completed" }, randomUUID()),
      { code: "Conflict", details: { reason: "booking_not_started" } });
    expect(await row(early.id)).toMatchObject({ outcome: null, outcome_set_at: null, outcome_set_by: null });
    expect(await actions(early.id)).toHaveLength(0);
    expect((await at(early.startsAt).setBookingOutcome(early.id, { outcome: "no_show" }, randomUUID())).result)
      .toMatchObject({ outcome: "no_show", outcomeAt: early.startsAt, changed: true });
    const old = await book();
    expect((await at(ms(old.endsAt) + 400 * 86_400_000).setBookingOutcome(old.id, { outcome: "completed" }, randomUUID())).result.changed)
      .toBe(true);
  });

  it("writes outbox, keeps stamp on repeat, records trail, never clears, replays/conflicts and races safely", async () => {
    const bk = await book(), now = during(bk), d1 = await at(now).setBookingOutcome(bk.id, { outcome: "no_show" }, randomUUID());
    const ev1 = await outbox(d1.actionId);
    expect(ev1.map((e) => e.event_type)).toEqual(["booking.outcome.set"]);
    expect(ev1[0]!.payload).toMatchObject({ actionId: d1.actionId, actionType: "booking.outcome.set",
      target: { type: "booking", id: bk.id }, result: { outcome: "no_show", changed: true } });
    const same = await at(now + 3_600_000, owner).setBookingOutcome(bk.id, { outcome: "no_show" }, randomUUID());
    expect(same.result).toMatchObject({ outcome: "no_show", outcomeAt: new Date(now).toISOString(), changed: false });
    expect(await row(bk.id)).toMatchObject({ outcome: "no_show", outcome_set_by: staff, outcome_set_at: new Date(now) });
    const ev2 = await outbox(same.actionId);
    expect(ev2.map((e) => e.event_type)).toEqual(["booking.outcome.set"]);
    expect(ev2[0]!.payload).toMatchObject({ actionId: same.actionId, result: { outcome: "no_show", changed: false } });
    expect((await actions(bk.id)).map((r) => r.result.changed)).toEqual([true, false]);
    const rep = await at(now + 60_000, owner).setBookingOutcome(bk.id, { outcome: "completed" }, randomUUID());
    const back = await at(now + 120_000).setBookingOutcome(bk.id, { outcome: "no_show" }, randomUUID());
    expect([rep.result.changed, back.result.changed, rep.result.outcomeAt]).toEqual([true, true, new Date(now + 60_000).toISOString()]);
    const trail = await actions(bk.id);
    expect([trail.map((r) => r.payload.outcome), trail.map((r) => r.actor_id)])
      .toEqual([["no_show", "completed", "no_show", "no_show"], [staff, owner, staff, owner]]);
    for (const outcome of [null, "unknown", ""])
      await expectRej(at(now).setBookingOutcome(bk.id, { outcome }, randomUUID()), { code: "ValidationFailed" });
    expect((await row(bk.id)).outcome).toBe("no_show");

    const ib = await book(), iNow = during(ib), key = randomUUID();
    const first = await at(iNow).setBookingOutcome(ib.id, { outcome: "completed" }, key);
    expect(await at(iNow + 600_000).setBookingOutcome(ib.id, { outcome: "completed" }, key)).toEqual({ ...first });
    await expect(at(iNow).setBookingOutcome(ib.id, { outcome: "no_show" }, key)).rejects.toBeInstanceOf(IdempotencyConflict);
    expect([(await row(ib.id)).outcome, (await actions(ib.id)).length]).toEqual(["completed", 1]);
    const race = await book(), rNow = during(race);
    const settled = await Promise.allSettled([at(rNow).setBookingOutcome(race.id, { outcome: "completed" }, randomUUID()),
      at(rNow, owner).setBookingOutcome(race.id, { outcome: "no_show" }, randomUUID())]);
    expect([settled.map((e) => e.status), ["completed", "no_show"].includes((await row(race.id)).outcome), (await actions(race.id)).length])
      .toEqual([["fulfilled", "fulfilled"], true, 2]);
  });

  it("handles cancelled bookings, validation and two-tenant API + runtime-role SQL isolation", async () => {
    const c = await book(); await a.cancelBooking(c.id, {}, randomUUID());
    await expectRej(at(during(c)).setBookingOutcome(c.id, { outcome: "completed" }, randomUUID()),
      { code: "Conflict", details: { reason: "booking_cancelled" } });
    expect(await row(c.id)).toMatchObject({ status: "cancelled", outcome: null });
    const m = await book(), now = during(m);
    await at(now).setBookingOutcome(m.id, { outcome: "completed" }, randomUUID());
    await at(now + 60_000).cancelBooking(m.id, { reason: "Changed mind" }, randomUUID());
    expect(await row(m.id)).toMatchObject({ status: "cancelled", outcome: null, outcome_set_at: null, outcome_set_by: null });
    const f = (await at(now).listBookings({ status: "cancelled", from: m.startsAt, to: m.endsAt })).items.find((i) => i.id === m.id);
    expect(f).toMatchObject({ status: "cancelled" }); expect(f).not.toHaveProperty("outcome");
    const v = await book(), vNow = during(v);
    for (const body of [undefined, null, {}, { outcome: "COMPLETED" }, { outcome: "cancelled" }, { outcome: 1 },
      { outcome: "completed", extra: true }, { outcome: ["completed"] }, "completed"])
      await expectRej(at(vNow).setBookingOutcome(v.id, body, randomUUID()), { code: "ValidationFailed" });
    await expectRej(at(vNow).setBookingOutcome("not-an-id", { outcome: "completed" }, randomUUID()), { code: "ValidationFailed" });
    await expectRej(a.setBookingOutcome(randomUUID(), { outcome: "completed" }, randomUUID()), { code: "NotFound" });

    const bk = await book(), bNow = at(during(bk), ownerB, fx.b.tenantId);
    await expectRej(bNow.setBookingOutcome(bk.id, { outcome: "completed" }, randomUUID()), { code: "NotFound" });
    await at(during(bk)).setBookingOutcome(bk.id, { outcome: "no_show" }, randomUUID());
    await expectRej(bNow.getBooking(bk.id), { code: "NotFound" });
    expect((await bNow.listBookings({ status: "all", limit: 100 })).items).toHaveLength(0);
    const own = await book(b, ridB);
    await expectRej(at(during(own)).setBookingOutcome(own.id, { outcome: "completed" }, randomUUID()), { code: "NotFound" });
    expect((await at(during(own), ownerB, fx.b.tenantId).setBookingOutcome(own.id, { outcome: "completed" }, randomUUID())).result.outcome)
      .toBe("completed");
    const sql = await book(), setSql = "UPDATE bookings SET outcome=$3, outcome_set_at=now(), outcome_set_by=$2 WHERE id=$1";
    expect((await fx.b.run((tx) => tx.query(setSql, [sql.id, ownerB, "completed"]))).rowCount).toBe(0);
    for (const [q, p] of [
      ["UPDATE bookings SET outcome='completed' WHERE id=$1", [sql.id]],
      ["UPDATE bookings SET outcome_set_at=now() WHERE id=$1", [sql.id]],
      ["UPDATE bookings SET outcome='completed', outcome_set_at=now(), outcome_set_by=NULL WHERE id=$1", [sql.id]],
      ["UPDATE bookings SET outcome_set_by=$2 WHERE id=$1", [sql.id, staff]],
    ] as const) expect(await errOf(sqlA(q, [...p]))).toMatchObject({ code: "23514", constraint: "bookings_outcome_fields" });
    expect(await errOf(sqlA(setSql, [sql.id, staff, "unknown"]))).toMatchObject({ code: "23514" });
    expect((await sqlA(setSql, [sql.id, staff, "no_show"])).rowCount).toBe(1);
    expect(await errOf(sqlA("UPDATE bookings SET starts_at=starts_at WHERE id=$1", [sql.id]))).toMatchObject({ code: "42501" });
    await a.cancelBooking(sql.id, {}, randomUUID());
    expect(await errOf(sqlA(setSql, [sql.id, staff, "completed"]))).toMatchObject({ code: "42501" });
    expect(await row(sql.id)).toMatchObject({ status: "cancelled", outcome: null });
  });
});
