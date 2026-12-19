// booking.cancel (B-29..B-35) through session and dispatcher under runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflict, type MessageSendRequested } from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { lockResource } from "../../src/booking/cancel.js";
import { createPublicSession } from "../../src/edge/public-session.js";
import { createSession, type EdgeDependencies, type Session } from "../../src/index.js";
import { bookingRow, errOf, msgCount, rejection, seedMember, seedPage, seedResource, slotSeq } from "./harness.js";

const START = Date.parse("2026-10-23T09:00:00.000Z"), nextStart = slotSeq();
let db: TestDatabase, fx: TwoTenantFixture;
let rid: string, pageId: string, owner: string, staff: string, ownerB: string, a: Session, b: Session;
const deps = (now = START): EdgeDependencies => ({ db: db.db, clock: { now: () => new Date(now) }, generateId: randomUUID });
const sFor = (uid: string, tid = fx.a.tenantId, now = START) => createSession(deps(now), { tenantId: tid, actorId: uid });
const book = async (s: Session = a, startsAt = nextStart()) => (await s.createBooking({ resourceId: rid, startsAt }, randomUUID())).result;
const link = async (bkId: string, name: string, email: string | null = `${randomUUID().slice(0, 8)}@example.com`, phone?: string) => {
  const cid = (await a.upsertContact({ displayName: name, ...(email ? { email } : {}), ...(phone ? { phone } : {}) },
    randomUUID())).result.contact.id;
  await a.linkBookingContact(bkId, { contactId: cid, expectedRevision: 0 }, randomUUID());
  return cid;
};
const outbox = async (aid: string) => (await fx.service((tx) => tx.query<{ event_type: string; payload: MessageSendRequested }>(
  "SELECT event_type, payload FROM outbox WHERE tenant_id=$1 AND action_id=$2", [fx.a.tenantId, aid]))).rows;
const row = (id: string) => bookingRow(fx.service, fx.a.tenantId, id);
const msgs = () => msgCount(fx.service, fx.a.tenantId);
const live = (s: string) => fx.service(async (tx) => (await tx.query(
  "SELECT 1 FROM bookings WHERE tenant_id=$1 AND resource_id=$2 AND starts_at=$3 AND status='confirmed'",
  [fx.a.tenantId, rid, s])).rowCount);
const expectRej = async (p: Promise<unknown>, match: Record<string, unknown>) => expect(await rejection(p)).toMatchObject(match);
const sqlA = (q: string, p: unknown[]) => fx.a.run((tx) => tx.query(q, p));

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  rid = (await seedResource(fx.service, fx.a.tenantId)).id; await seedResource(fx.service, fx.b.tenantId);
  await fx.service((tx) => tx.query("UPDATE tenants SET name='Corner Clinic' WHERE tenant_id=$1", [fx.a.tenantId]));
  pageId = await seedPage(fx.service, fx.a.tenantId, [rid], new Date(START));
  owner = await seedMember(fx.service, fx.a.tenantId, "owner", new Date(START));
  staff = await seedMember(fx.service, fx.a.tenantId, "staff", new Date(START));
  ownerB = await seedMember(fx.service, fx.b.tenantId, "owner", new Date(START));
  a = sFor(staff); b = sFor(ownerB, fx.b.tenantId);
});
afterAll(async () => { await db?.close(); });

describe("cancelling, listing, bounds and validation (B-29, B-30)", () => {
  it("staff cancels with trimmed reason + audit row; owner cancels without body; lists filter accurately", async () => {
    const bk = await book(), done = await a.cancelBooking(bk.id, { reason: "  Staff sick  " }, randomUUID());
    expect(done.result).toMatchObject({ booking: { id: bk.id, status: "cancelled", startsAt: bk.startsAt },
      cancelledAt: new Date(START).toISOString(), reason: "Staff sick", customerNotice: "no_customer" });
    expect(await row(bk.id)).toMatchObject({ status: "cancelled", cancelled_by: staff,
      cancel_reason: "Staff sick", cancelled_at: new Date(START) });
    const act = (await fx.service((tx) => tx.query<{ action_type: string }>(
      "SELECT action_type FROM actions WHERE tenant_id=$1 AND id=$2", [fx.a.tenantId, done.actionId]))).rows[0]!;
    expect(act.action_type).toBe("booking.cancel");
    const b2 = await book();
    expect((await sFor(owner).cancelBooking(b2.id, undefined, randomUUID())).result)
      .toMatchObject({ booking: { status: "cancelled" }, reason: null });
    expect(await row(b2.id)).toMatchObject({ cancelled_by: owner, cancel_reason: null });

    const [kept, gone] = [await book(), await book()];
    await a.cancelBooking(gone.id, { reason: "Moved away" }, randomUUID());
    const win = { from: kept.startsAt, to: new Date(Date.parse(gone.endsAt) + 86_400_000).toISOString() };
    const ids = async (status?: "confirmed" | "cancelled" | "all") =>
      (await a.listBookings({ limit: 100, ...win, ...(status ? { status } : {}) })).items.map((i) => i.id);
    expect([await ids(), await ids("confirmed"), await ids("cancelled"), await ids("all")]).toEqual([
      expect.arrayContaining([kept.id]), expect.arrayContaining([kept.id]),
      expect.arrayContaining([gone.id]), expect.arrayContaining([kept.id, gone.id])]);
    expect([await ids(), await ids("confirmed"), await ids("cancelled")])
      .toEqual([expect.not.arrayContaining([gone.id]), expect.not.arrayContaining([gone.id]), expect.not.arrayContaining([kept.id])]);
    expect(await a.getBooking(gone.id))
      .toMatchObject({ id: gone.id, cancelledAt: new Date(START).toISOString(), cancellationReason: "Moved away" });
    const lv = await a.getBooking(kept.id);
    expect(lv).not.toHaveProperty("cancelledAt"); expect(lv).not.toHaveProperty("cancellationReason");
  });

  it("refuses booking_over, unknown IDs, and malformed bodies/IDs without writing", async () => {
    const bk = await book();
    await expectRej(sFor(staff, fx.a.tenantId, Date.parse(bk.endsAt) + 1000).cancelBooking(bk.id, {}, randomUUID()),
      { code: "Conflict", details: { reason: "booking_over" } });
    await expectRej(a.cancelBooking(randomUUID(), {}, randomUUID()), { code: "NotFound" });
    for (const body of [{ reason: "x".repeat(501) }, { reason: "" }, { notifyCustomer: "yes" }, { extra: true },
      { reason: "bad\u0000text" }, { reason: "two\nlines" }, { reason: "two\r\nlines" }, { reason: "para\u2029sep" }, null])
      await expectRej(a.cancelBooking(bk.id, body, randomUUID()), { code: "ValidationFailed" });
    await expectRej(a.cancelBooking("not-an-id", {}, randomUUID()), { code: "ValidationFailed" });
    expect(await row(bk.id)).toMatchObject({ status: "confirmed", cancelled_at: null });
  });
});

describe("freed slot, concurrency, idempotency and notice (B-21, B-31..B-33)", () => {
  it("frees slot, races creates/cancels/cancel-vs-create, checks clock after lock, replays idempotently", async () => {
    const s1 = nextStart(), f1 = await book(a, s1);
    const rg = { resourceId: rid, from: s1, to: new Date(Date.parse(s1) + 3_600_000).toISOString() };
    expect((await a.findSlots(rg)).slots.map((s) => s.startsAt)).not.toContain(s1);
    await expectRej(a.createBooking({ resourceId: rid, startsAt: s1 }, randomUUID()), { code: "Conflict" });
    await a.cancelBooking(f1.id, {}, randomUUID());
    expect((await a.findSlots(rg)).slots.map((s) => s.startsAt)).toContain(s1);
    expect([(await book(a, s1)).id !== f1.id, await live(s1)]).toEqual([true, 1]);

    const raced = nextStart(), prior = await book(a, raced); await a.cancelBooking(prior.id, {}, randomUUID());
    const cr = await Promise.allSettled([sFor(staff).createBooking({ resourceId: rid, startsAt: raced }, randomUUID()),
      sFor(owner).createBooking({ resourceId: rid, startsAt: raced }, randomUUID())]);
    expect(cr.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect((cr.find((e) => e.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "Conflict" });
    expect(await live(raced)).toBe(1);

    const bk = await book(); await link(bk.id, "Dee Race"); const m0 = await msgs();
    const two = await Promise.all([sFor(staff).cancelBooking(bk.id, { reason: "one" }, randomUUID()),
      sFor(owner).cancelBooking(bk.id, { reason: "two" }, randomUUID())]);
    expect([two.map((d) => d.result.customerNotice).sort(), await msgs(), new Set(two.map((d) => d.result.reason)).size,
      (await row(bk.id)).cancel_reason]).toEqual([["already_cancelled", "queued"], m0 + 1, 1, two[0]!.result.reason]);

    const s2 = nextStart(), b2 = await book(a, s2);
    const race = await Promise.allSettled([sFor(staff).cancelBooking(b2.id, {}, randomUUID()),
      sFor(owner).createBooking({ resourceId: rid, startsAt: s2 }, randomUUID())]);
    expect(race[0]!.status).toBe("fulfilled");
    if (race[1]!.status === "rejected") expect(race[1]!.reason).toMatchObject({ code: "Conflict" });
    expect([await live(s2), (await row(b2.id)).status]).toEqual([race[1]!.status === "fulfilled" ? 1 : 0, "cancelled"]);

    const b3 = await book(); let now = START, locked!: () => void, release!: () => void;
    const slow = createSession({ db: db.db, clock: { now: () => new Date(now) }, generateId: randomUUID },
      { tenantId: fx.a.tenantId, actorId: staff });
    const hasLock = new Promise<void>((r) => { locked = r; }), held = new Promise<void>((r) => { release = r; });
    const holder = fx.service(async (tx) => { await lockResource(tx, fx.a.tenantId, rid); locked(); await held; });
    await hasLock; const att = rejection(slow.cancelBooking(b3.id, {}, randomUUID()));
    await new Promise((r) => setTimeout(r, 300)); now = Date.parse(b3.endsAt) + 1000; release(); await holder;
    expect(await att).toMatchObject({ code: "Conflict", details: { reason: "booking_over" } });
    expect((await row(b3.id)).status).toBe("confirmed");

    const ib = await book(), key = randomUUID(); await link(ib.id, "Ana Ruiz");
    const one = await a.cancelBooking(ib.id, { reason: "First" }, key);
    expect([await a.cancelBooking(ib.id, { reason: "First" }, key), one.result.customerNotice]).toEqual([one, "queued"]);
    expect(await rejection(a.cancelBooking(ib.id, { reason: "Second" }, key))).toBeInstanceOf(IdempotencyConflict);
    const before = await msgs(), again = await a.cancelBooking(ib.id, { reason: "Other" }, randomUUID());
    expect([again.actionId !== one.actionId, await msgs()]).toEqual([true, before]);
    expect(again.result).toMatchObject({ customerNotice: "already_cancelled", reason: "First", cancelledAt: one.result.cancelledAt });
    expect(await row(ib.id)).toMatchObject({ cancel_reason: "First", cancelled_by: staff });
  });

  it("queues transactional email omitting reason, honors off/no_customer/no_email, and notifies web bookings", async () => {
    const b1 = await book(a, "2026-11-20T11:00:00.000Z"), ana = await link(b1.id, "Ana Ruiz");
    const d1 = await a.cancelBooking(b1.id, { reason: "Private: the doctor quit" }, randomUUID());
    const [ev] = await outbox(d1.actionId);
    expect([d1.result.customerNotice, ev!.event_type]).toEqual(["queued", "message.send_requested"]);
    expect(ev!.payload).toMatchObject({ contactId: ana, channel: "email", purpose: "transactional" });
    for (const part of ["is cancelled", "11:00 AM"]) expect(ev!.payload.subject).toContain(part);
    for (const part of ["Hi Ana,", "Corner Clinic", "(UTC)"]) expect(ev!.payload.body).toContain(part);
    expect(JSON.stringify(ev!.payload)).not.toContain("doctor quit");

    const b2 = await book(); await link(b2.id, "Ben Okafor");
    const d2 = await a.cancelBooking(b2.id, { notifyCustomer: false }, randomUUID());
    expect([d2.result.customerNotice, (await outbox(d2.actionId)).map((e) => e.event_type)]).toEqual(["off", ["booking.cancel"]]);
    expect((await a.cancelBooking((await book()).id, {}, randomUUID())).result.customerNotice).toBe("no_customer");
    const b3 = await book(); await link(b3.id, "Cy Dole", null, "+14155550100");
    const d3 = await a.cancelBooking(b3.id, {}, randomUUID());
    expect([d3.result.customerNotice, (await outbox(d3.actionId)).map((e) => e.event_type)]).toEqual(["no_email", ["booking.cancel"]]);

    const rep = await createPublicSession(deps(), { tenantId: fx.a.tenantId, pageId }).request({
      resourceId: rid, startsAt: nextStart(), name: "Web Visitor", email: `${randomUUID().slice(0, 8)}@example.com`,
      phone: null, notes: null, consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" },
    randomUUID());
    const webId = (await fx.service((tx) => tx.query<{ id: string }>(
      "SELECT id FROM bookings WHERE tenant_id=$1 AND intake_item_id=$2", [fx.a.tenantId, rep.requestId]))).rows[0]!.id;
    const wd = await a.cancelBooking(webId, {}, randomUUID());
    expect([wd.result.customerNotice, (await outbox(wd.actionId))[0]!.payload.body.includes("Hi Web,")]).toEqual(["queued", true]);
  });
});

describe("two tenants, runtime role and exclusion constraint (B-32, B-35)", () => {
  it("hides tenant A from B, enforces RLS/stamp/no-reopen for authenticated & zs_runtime, and exclusion rule", async () => {
    const bk = await book();
    await expectRej(b.cancelBooking(bk.id, {}, randomUUID()), { code: "NotFound" });
    expect([(await row(bk.id)).status, (await b.listBookings({ status: "all", limit: 100 })).items.length]).toEqual(["confirmed", 0]);
    expect((await fx.b.run((tx) => tx.query("UPDATE bookings SET status='cancelled', cancelled_at=now() WHERE id=$1", [bk.id])))
      .rowCount).toBe(0);
    expect(await errOf(sqlA("UPDATE bookings SET status='cancelled' WHERE id=$1", [bk.id])))
      .toMatchObject({ code: "23514", constraint: "bookings_cancelled_fields" });
    await a.cancelBooking(bk.id, { reason: "Private" }, randomUUID());
    await expectRej(b.getBooking(bk.id), { code: "NotFound" });
    expect((await b.listBookings({ status: "cancelled", limit: 100 })).items).toHaveLength(0);

    const reopen = "UPDATE bookings SET status='confirmed', cancelled_at=NULL, cancelled_by=NULL, cancel_reason=NULL WHERE id=$1";
    for (const q of [reopen, "UPDATE bookings SET starts_at=starts_at WHERE id=$1"])
      expect(await errOf(sqlA(q, [bk.id]))).toMatchObject({ code: "42501" });
    expect(await errOf(fx.a.run(async (tx) => {
      await tx.query("RESET ROLE");
      expect((await tx.query("SELECT current_user AS u")).rows[0]).toEqual({ u: "zs_runtime" });
      return tx.query(reopen, [bk.id]);
    }))).toMatchObject({ code: "42501" });
    expect((await row(bk.id)).status).toBe("cancelled");

    const sql = "INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at," +
      "buffer_before_minutes,buffer_after_minutes,status,created_at,cancelled_at) VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,$6,$7,$8)";
    const r = (status: string, stamp: Date | null) =>
      [fx.a.tenantId, randomUUID(), rid, "2027-03-01T09:00:00Z", "2027-03-01T10:00:00Z", status, new Date(START), stamp];
    await fx.service((tx) => tx.query(sql, r("cancelled", new Date(START))));
    await fx.service((tx) => tx.query(sql, r("confirmed", null)));
    expect(await errOf(fx.service((tx) => tx.query(sql, r("confirmed", null)))))
      .toMatchObject({ code: "23P01", constraint: "bookings_resource_occupied_excl" });
    await fx.service((tx) => tx.query(sql, r("cancelled", new Date(START))));
  });
});
