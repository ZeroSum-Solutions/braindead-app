import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBookingCommandSchema, ValidationFailed, type BookingResource, type CreateBookingCommand } from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { createBooking, findSlots, getAvailableSlots, type DispatchContext } from "../../src/index.js";
import { bookingCmd, callCreateBooking, errOf, seedExternal, seedResource, tableCounts } from "./harness.js";

let db: TestDatabase;
beforeAll(async () => { db = await createTestDatabase(undefined, { nonSuperuserMigrator: true }); });
afterAll(async () => { await db?.close(); });

const d = (day: number, hr: number, min = 0, ms = 0) =>
  `2026-10-${String(day).padStart(2, "0")}T${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}` +
  `:00.${String(ms).padStart(3, "0")}Z`;
const MON8 = d(19, 8), ZERO = { bookings: 0, actions: 0, outbox: 0 };
const CFG: Partial<BookingResource> = {
  weekly: [{ weekday: 7, windows: [{ startMinute: 1380, endMinute: 1440 }] },
    { weekday: 1, windows: [{ startMinute: 0, endMinute: 120 }, { startMinute: 540, endMinute: 1020 }] }],
  slotLengthMinutes: 30, slotStepMinutes: 30, bufferBeforeMinutes: 15, bufferAfterMinutes: 15,
  minimumNoticeMinutes: 60, bookingHorizonMinutes: 10080,
};
async function world(ov: Partial<BookingResource> = {}) {
  const fx = await createTwoTenantFixture(db), c = { ...CFG, ...ov };
  return { fx, a: await seedResource(fx.service, fx.a.tenantId, c), b: await seedResource(fx.service, fx.b.tenantId, c) };
}
const actors = new Map<string, string>();
const actorFor = (tid: string) => actors.get(tid) ?? (actors.set(tid, randomUUID()), actors.get(tid)!);
const book = (cmd: CreateBookingCommand, now = MON8, over: Partial<DispatchContext> = {}) =>
  callCreateBooking(db.db, actorFor(cmd.target.tenantId), cmd, now, over);
const counts = (f: TwoTenantFixture, tid: string) => tableCounts(f.service, tid);
const fail = async (p: Promise<unknown>, exp: Record<string, unknown>) => expect(await errOf(p)).toMatchObject(exp);
const UNV = { code: "Conflict", details: { reason: "slot_unavailable" } };

describe("booking.create through the shared dispatcher (B-17..B-23)", () => {
  it("commits state/action/outbox together, replays retries, rejects changed payload and races (B-20)", async () => {
    const { fx, a } = await world(), cmd = bookingCmd(a.tenantId, a.id, d(19, 10)), first = await book(cmd);
    expect(first.result).toEqual({ id: cmd.payload.bookingId, tenantId: a.tenantId, resourceId: a.id,
      startsAt: d(19, 10), endsAt: d(19, 10, 30), occupiedStartsAt: d(19, 9, 45), occupiedEndsAt: d(19, 10, 45),
      bufferBeforeMinutes: 15, bufferAfterMinutes: 15, status: "confirmed", createdAt: MON8 });
    expect([await book(cmd, d(19, 9)), await counts(fx, a.tenantId)]).toEqual([first, { bookings: 1, actions: 1, outbox: 1 }]);
    const st = await fx.service(async (tx) => (await tx.query(
      "SELECT b.status, b.created_at, o.event_type, o.payload->'result'->>'id' AS eb FROM bookings b JOIN actions x ON x.tenant_id=" +
      "b.tenant_id JOIN outbox o ON o.action_id=x.id WHERE b.tenant_id=$1", [a.tenantId])).rows[0]);
    expect(st).toMatchObject({ status: "confirmed", event_type: "booking.create",
      eb: cmd.payload.bookingId, created_at: new Date(MON8) });
    await fail(book(createBookingCommandSchema.parse({ ...cmd, payload: { ...cmd.payload, startsAt: d(19, 11) } })),
      { code: "IdempotencyConflict" });

    for (const slots of [[d(19, 10), d(19, 10, 30)], Array.from({ length: 6 }, () => d(19, 13))]) {
      const w = await world();
      const res = await Promise.allSettled(slots.map((s) => book(bookingCmd(w.a.tenantId, w.a.id, s))));
      expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of res) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "Conflict" });
      expect(await counts(w.fx, w.a.tenantId)).toEqual({ bookings: 1, actions: 1, outbox: 1 });
    }
  });

  it.each([
    ["misaligned start", d(19, 10, 10), MON8], ["outside working hours", d(19, 17), MON8],
    ["1ms short of notice", d(19, 9), d(19, 8, 0, 1)], ["start in the past", d(19, 9), d(19, 12)],
    ["start at horizon", d(26, 9), d(19, 9)],
  ])("rejects %s with slot_unavailable", async (_n, s, now) => {
    const { fx, a } = await world();
    await fail(book(bookingCmd(a.tenantId, a.id, s), now), UNV);
    expect(await counts(fx, a.tenantId)).toEqual(ZERO);
  });

  it("rechecks stale blocks, exact bounds, cross-midnight buffers (B-15), and saved buffers (B-22)", async () => {
    const { fx, a } = await world();
    expect(getAvailableSlots({ resource: a, range: { startsAt: d(19, 13), endsAt: d(19, 13, 30) }, busy: [] },
      { clock: { now: () => new Date(MON8) } }).slots).toHaveLength(1);
    await seedExternal(fx.service, a, d(19, 13, 40), d(19, 14), MON8);
    await fail(book(bookingCmd(a.tenantId, a.id, d(19, 13))), UNV);
    expect(await counts(fx, a.tenantId)).toEqual(ZERO);
    await expect(book(bookingCmd(a.tenantId, a.id, d(19, 9)), MON8)).resolves.toBeDefined();
    await expect(book(bookingCmd(a.tenantId, a.id, d(26, 9)), d(19, 9, 0, 1))).resolves.toBeDefined();

    const sun = await world(), s0 = d(18, 20);
    await book(bookingCmd(sun.a.tenantId, sun.a.id, d(18, 23, 30)), s0);
    await fail(book(bookingCmd(sun.a.tenantId, sun.a.id, d(19, 0)), s0), UNV);
    await book(bookingCmd(sun.a.tenantId, sun.a.id, d(19, 0, 30)), s0);
    const ext = await world();
    await seedExternal(ext.fx.service, ext.a, d(19, 0, 10), d(19, 0, 20), MON8);
    await fail(book(bookingCmd(ext.a.tenantId, ext.a.id, d(18, 23, 30)), s0), UNV);
    await expect(book(bookingCmd(ext.a.tenantId, ext.a.id, d(18, 23)), s0)).resolves.toBeDefined();

    const buf = await world();
    await book(bookingCmd(buf.a.tenantId, buf.a.id, d(19, 10)));
    await buf.fx.service((tx) => tx.query("UPDATE booking_resources SET buffer_before_minutes=0, buffer_after_minutes=0 WHERE tenant_id=$1",
      [buf.a.tenantId]));
    expect((await buf.fx.service(async (tx) => (await tx.query(
      "SELECT occupied_ends_at, buffer_before_minutes, buffer_after_minutes FROM bookings WHERE tenant_id=$1",
      [buf.a.tenantId])).rows[0])).buffer_after_minutes).toBe(15);
    await fail(book(bookingCmd(buf.a.tenantId, buf.a.id, d(19, 10, 30))), UNV);
    expect((await book(bookingCmd(buf.a.tenantId, buf.a.id, d(19, 11)))).result)
      .toMatchObject({ bufferBeforeMinutes: 0, occupiedStartsAt: d(19, 11) });
  });

  it("denies foreign/absent resources (B-19), scopes id_in_use, rolls back, holds B-21 lock, validates zone", async () => {
    const { fx, a, b } = await world();
    await fail(book(bookingCmd(a.tenantId, b.id, d(19, 10))), { code: "TenantDenied" });
    await fail(book(bookingCmd(a.tenantId, randomUUID(), d(19, 10))), { code: "TenantDenied" });
    const first = bookingCmd(a.tenantId, a.id, d(19, 10)); await book(first);
    await fail(book(bookingCmd(a.tenantId, a.id, d(19, 14), { bookingId: first.payload.bookingId })),
      { code: "Conflict", details: { reason: "id_in_use" } });
    expect((await book(bookingCmd(b.tenantId, b.id, d(19, 10), { bookingId: first.payload.bookingId }))).result)
      .toMatchObject({ id: first.payload.bookingId, tenantId: b.tenantId });

    const rb = await world(); let calls = 0;
    await fail(book(bookingCmd(rb.a.tenantId, rb.a.id, d(19, 10)), MON8,
      { generateId: () => (++calls === 1 ? "not-a-uuid" : randomUUID()) }), { code: "ValidationFailed" });
    const bad = bookingCmd(rb.a.tenantId, rb.a.id, d(19, 10));
    await fail(book(bad, MON8, { resolveApproval: async () => ({ tenantId: rb.a.tenantId, actorId: actorFor(rb.a.tenantId),
      actionType: "booking.create", target: bad.target, payload: { ...bad.payload, startsAt: d(19, 11) },
      approvalReference: bad.approvalReference }) }), { code: "BindingMismatch" });
    expect(await counts(rb.fx, rb.a.tenantId)).toEqual(ZERO);

    const w = await world(), wr = await db.pool.connect();
    try {
      await wr.query("BEGIN");
      await wr.query("SELECT pg_advisory_xact_lock(hashtextextended('booking-resource:' || $1::uuid::text || ':' || $2::uuid::text, 0))",
        [w.a.tenantId.toUpperCase(), w.a.id.toUpperCase()]);
      await wr.query("INSERT INTO booking_external_blocks (tenant_id,id,resource_id,starts_at,ends_at,source,created_at) " +
        "VALUES ($1,$2,$3,$4,$5,'calendar-sync',$6)", [w.a.tenantId, randomUUID(), w.a.id, d(19, 15), d(19, 15, 30), MON8]);
      let settled = false;
      const pend = errOf(book(bookingCmd(w.a.tenantId, w.a.id, d(19, 15)))).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 300)); expect(settled).toBe(false);
      await wr.query("COMMIT"); expect(await pend).toMatchObject(UNV);
    } finally { wr.release(); }
    const own = await db.pool.connect();
    try {
      await own.query("BEGIN"); await own.query(`SET LOCAL ROLE "${db.migrator!}"`);
      await own.query("ALTER TABLE booking_resources NO FORCE ROW LEVEL SECURITY, DISABLE TRIGGER booking_resources_time_zone_known");
      expect((await own.query("UPDATE booking_resources SET time_zone='Not/AZone' WHERE tenant_id=$1", [w.a.tenantId])).rowCount).toBe(1);
      await own.query("ALTER TABLE booking_resources FORCE ROW LEVEL SECURITY, ENABLE TRIGGER booking_resources_time_zone_known");
      await own.query("COMMIT");
    } catch (e) { await own.query("ROLLBACK"); throw e; } finally { own.release(); }
    expect(await errOf(book(bookingCmd(w.a.tenantId, w.a.id, d(19, 10))))).toBeInstanceOf(ValidationFailed);
    expect(await counts(w.fx, w.a.tenantId)).toEqual(ZERO); void fx;
  });

  it.each([
    ["appointment end", { bufferBeforeMinutes: 0, bufferAfterMinutes: 0 }],
    ["occupied end", { slotLengthMinutes: 15, bufferBeforeMinutes: 0, bufferAfterMinutes: 30 }],
  ])("rejects derived %s outside instant range", async (_n, ch) => {
    const { fx, a } = await world({ weekly: [{ weekday: 5, windows: [{ startMinute: 0, endMinute: 1440 }] }],
      slotLengthMinutes: 60, minimumNoticeMinutes: 0, ...ch });
    expect(await errOf(book(bookingCmd(a.tenantId, a.id, "9999-12-31T23:30:00.000Z"), "9999-12-31T00:00:00.000Z")))
      .toBeInstanceOf(ValidationFailed);
    expect(await counts(fx, a.tenantId)).toEqual(ZERO);
  });

  it.each([
    ["before", { bufferBeforeMinutes: 1440, bufferAfterMinutes: 0 }, "0001-01-01T00:00:00.000Z", "0001-01-02T00:00:00.000Z"],
    ["after", { bufferBeforeMinutes: 0, bufferAfterMinutes: 1440 }, "9999-12-31T00:00:00.000Z", "9999-12-31T23:59:59.999Z"],
  ])("rejects slot read widened by %s buffer outside range", async (_n, bufs, from, to) => {
    const { a } = await world({ ...bufs, minimumNoticeMinutes: 0 });
    expect(await errOf(db.db.tenant(a.tenantId, (tx) => findSlots(tx, a.tenantId, { resourceId: a.id, from, to }, new Date(from)))))
      .toBeInstanceOf(ValidationFailed);
    const { a: un } = await world({ bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0 });
    await expect(db.db.tenant(un.tenantId, (tx) => findSlots(tx, un.tenantId, { resourceId: un.id, from, to }, new Date(from))))
      .resolves.toMatchObject({ resourceId: un.id });
  });

  it.each([
    ["accept", "2026-10-19T09:00:00.000123Z", "2026-10-19T09:45:00.000000Z"],
    ["accept", "2026-10-19T09:00:00.000123Z", "2026-10-19T09:44:59.999999Z"],
    ["accept", "2026-10-19T10:45:00.000000Z", "2026-10-19T11:00:00.000789Z"],
    ["accept", "2026-10-19T10:45:00.000001Z", "2026-10-19T11:00:00.000789Z"],
    ["reject", "2026-10-19T09:00:00.000000Z", "2026-10-19T09:45:00.000001Z"],
    ["reject", "2026-10-19T10:44:59.999999Z", "2026-10-19T11:00:00.000000Z"],
  ])("sub-ms busy row %s [%s, %s)", async (mode, from, to) => {
    const { fx, a } = await world();
    await fx.service((tx) => tx.query("INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at," +
      "occupied_ends_at,buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,'confirmed',$6)",
    [a.tenantId, randomUUID(), a.id, from, to, MON8]));
    if (mode === "accept") await expect(book(bookingCmd(a.tenantId, a.id, d(19, 10)))).resolves.toBeDefined();
    else await fail(book(bookingCmd(a.tenantId, a.id, d(19, 10))), UNV);
  });

  it("accepts touching microsecond external blocks and rejects invalid command/envelope (B-18)", async () => {
    const { fx, a } = await world();
    await seedExternal(fx.service, a, "2026-10-19T09:00:00.000123Z", "2026-10-19T09:45:00.000000Z", MON8);
    await seedExternal(fx.service, a, "2026-10-19T10:45:00.000000Z", "2026-10-19T11:00:00.000789Z", MON8);
    await expect(book(bookingCmd(a.tenantId, a.id, d(19, 10)))).resolves.toBeDefined();
    const spy = vi.fn(), bad = { ...bookingCmd(randomUUID(), randomUUID(), d(19, 10)), payload: { bookingId: randomUUID() } };
    await fail(createBooking(bad as unknown as CreateBookingCommand, { dispatch: spy }), { code: "ValidationFailed" });
    expect(spy).not.toHaveBeenCalled();
    await fail(createBooking(bookingCmd(randomUUID(), randomUUID(), d(19, 10)),
      { dispatch: async () => ({ actionId: randomUUID(), result: { id: "x" } }) }), { code: "ValidationFailed" });
  });
});

describe("booking tables under the runtime role (B-21/B-25/B-28)", () => {
  const row = (tid: string, rid: string, s: string, e: string) => [tid, randomUUID(), rid, s, e, s, e, 0, 0, MON8];
  const ins = "INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at," +
    "buffer_before_minutes,buffer_after_minutes,status,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'confirmed',$10)";
  const EXCL = { code: "23P01", constraint: "bookings_resource_occupied_excl" };

  it("enforces exclusion constraint, concurrent direct inserts, RLS WITH CHECK and forced RLS", async () => {
    const { fx, a, b } = await world();
    await fx.a.run((tx) => tx.query(ins, row(a.tenantId, a.id, d(20, 9), d(20, 10))));
    await fx.a.run((tx) => tx.query(ins, row(a.tenantId, a.id, d(20, 10), d(20, 11))));
    await fail(fx.a.run((tx) => tx.query(ins, row(a.tenantId, a.id, d(20, 9, 30), d(20, 10, 30)))), EXCL);
    let release!: () => void, inserted!: () => void, secondSettled = false;
    const held = new Promise<void>((r) => { release = r; }), firstIn = new Promise<void>((r) => { inserted = r; });
    const first = fx.a.run(async (tx) => {
      await tx.query(ins, row(a.tenantId, a.id, d(21, 9), d(21, 10))); inserted(); await held;
    });
    await firstIn;
    const second = fx.a.run((tx) => tx.query(ins, row(a.tenantId, a.id, d(21, 9, 30), d(21, 10, 30))))
      .finally(() => { secondSettled = true; });
    const results = Promise.allSettled([first, second]);
    await new Promise((r) => setTimeout(r, 200)); expect(secondSettled).toBe(false);
    release(); const [won, lost] = await results;
    expect(won.status).toBe("fulfilled");
    expect(lost).toMatchObject({ status: "rejected", reason: EXCL });

    await fail(fx.a.run((tx) => tx.query(ins, row(b.tenantId, b.id, d(20, 9), d(20, 10)))), { code: "42501" });
    await fx.b.run((tx) => tx.query(ins, row(b.tenantId, b.id, d(20, 9), d(20, 10))));
    for (const tbl of ["booking_resources", "bookings", "booking_external_blocks"])
      expect((await fx.a.run((tx) => tx.query(`SELECT 1 FROM ${tbl} WHERE tenant_id=$1`, [b.tenantId]))).rowCount, tbl).toBe(0);
    await fail(fx.a.run((tx) => tx.query("UPDATE booking_resources SET slot_length_minutes=60")), { code: "42501" });
    expect(await fx.service(async (tx) => (await tx.query(
      "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace " +
      "AND relname IN ('booking_resources','bookings','booking_external_blocks') ORDER BY relname")).rows))
      .toEqual(["booking_external_blocks", "booking_resources", "bookings"]
        .map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
  });

  it.each([
    ["weekly not array", { weekly: "{}" }],
    ["extra window key", { weekly: JSON.stringify([{ weekday: 1, windows: [{ startMinute: 1, endMinute: 2, x: 1 }] }]) }],
    ["duplicate weekday", { weekly: JSON.stringify([{ weekday: 1, windows: [] }, { weekday: 1, windows: [] }]) }],
    ["impossible override date", { overrides: JSON.stringify([{ date: "2026-02-30", windows: [] }]) }],
    ["zone without slash", { time_zone: "EST5EDT" }], ["zero step", { slot_step_minutes: 0 }],
  ])("rejects stored resource config: %s", async (_n, ch) => {
    const fx = await createTwoTenantFixture(db);
    const v = { time_zone: "UTC", weekly: "[]", overrides: JSON.stringify([{ date: "2026-10-19", windows: [] }]),
      slot_step_minutes: 30, ...ch };
    await fail(fx.service((tx) => tx.query(
      "INSERT INTO booking_resources (tenant_id,id,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes," +
      "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) " +
      "VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,30,$6,0,0,0,60)",
      [fx.a.tenantId, randomUUID(), v.time_zone, v.weekly, v.overrides, v.slot_step_minutes])), { code: "23514" });
  });
});
