// Customer self-service booking link (BS-1..BS-8, BS-11) through manage/public sessions under runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionError, idempotencyKeySchema, SELF_CANCEL_ACTION, SELF_RESCHEDULE_ACTION, type MessageSendRequested } from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { businessEvents } from "../../src/automation/events.js";
import { confirmBooking, confirmBudget } from "../../src/edge/confirm-booking.js";
import { createManageSession } from "../../src/edge/manage-session.js";
import { createPublicSession, publicIntakeActorId } from "../../src/edge/public-session.js";
import {
  confirmationMessageId, createSession, directDispatch, signManageToken, verifyManageToken, type EdgeDependencies,
} from "../../src/index.js";
import { allDayWeekly, bookingRow, msgCount, rejection, seedMember, seedPage, slotSeq } from "./harness.js";

const START = Date.parse("2026-10-23T09:00:00.000Z"), SECRET = "k".repeat(40), BASE = "https://hub.example.com";
const nextStart = slotSeq();
let db: TestDatabase, fx: TwoTenantFixture;
let rid: string, fineRid: string, ridB: string, pageId: string, pageIdB: string, owner: string;
const deps = (now = START, keys = true, base = BASE): EdgeDependencies => ({
  db: db.db, clock: { now: () => new Date(now) }, generateId: randomUUID,
  ...(keys ? { bookingKeys: { secret: SECRET, publicBaseUrl: base } } : {}),
});
const manage = (now = START) => createManageSession(deps(now), { current: SECRET }, BASE);
const tok = (bid: string, startsAt: string, tid = fx.a.tenantId) =>
  signManageToken(SECRET, { tenantId: tid, bookingId: bid, expiresAt: Math.ceil(Date.parse(startsAt) / 1000) });
const hFor = (bid: string, startsAt: string, now = START) => manage(now).open(tok(bid, startsAt))!;
const runDirect = (now = START, base = BASE) => directDispatch(deps(now), fx.a.tenantId, publicIntakeActorId(fx.a.tenantId),
  async () => undefined, { manage: { secret: SECRET, publicBaseUrl: base } });
const row = (id: string) => bookingRow(fx.service, fx.a.tenantId, id);
const msgs = () => msgCount(fx.service, fx.a.tenantId);
const expectRej = async (p: Promise<unknown>, code: string, reason?: string) =>
  expect(await rejection(p)).toMatchObject(reason ? { code, details: { reason } } : { code });

async function vBook(ov: {
  tid?: string; page?: string; email?: string; phone?: string | null; startsAt?: string;
  res?: string; keys?: boolean; key?: string; name?: string; base?: string;
} = {}) {
  const tid = ov.tid ?? fx.a.tenantId, startsAt = ov.startsAt ?? nextStart();
  const reply = await createPublicSession(deps(START, ov.keys ?? true, ov.base ?? BASE), { tenantId: tid, pageId: ov.page ?? pageId })
    .request({ resourceId: ov.res ?? rid, startsAt, name: ov.name ?? "Web Visitor", phone: ov.phone ?? null,
      email: ov.email ?? `${randomUUID().slice(0, 8)}@example.com`, notes: null,
      consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" }, ov.key ?? randomUUID());
  const id = (await fx.service((tx) => tx.query<{ id: string }>(
    "SELECT id FROM bookings WHERE tenant_id=$1 AND intake_item_id=$2", [tid, reply.requestId]))).rows[0]!.id;
  return { id, startsAt, intakeItemId: reply.requestId, reply };
}
const confs = async (bid: string) => (await fx.service((tx) => tx.query<{ payload: MessageSendRequested }>(
  "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2",
  [fx.a.tenantId, confirmationMessageId(fx.a.tenantId, bid)]))).rows.map((r) => r.payload);
const liveAt = async (r: string, s: string) => (await fx.service((tx) => tx.query(
  "SELECT 1 FROM bookings WHERE tenant_id=$1 AND resource_id=$2 AND starts_at=$3 AND status='confirmed'",
  [fx.a.tenantId, r, s]))).rowCount;

beforeAll(async () => {
  db = await createTestDatabase(); fx = await createTwoTenantFixture(db);
  rid = randomUUID(); fineRid = randomUUID(); ridB = randomUUID();
  const weekly = JSON.stringify(allDayWeekly(540, 1020));
  await fx.service(async (tx) => {
    for (const [tid, id, step] of [[fx.a.tenantId, rid, 60], [fx.a.tenantId, fineRid, 30], [fx.b.tenantId, ridB, 60]] as const)
      await tx.query("INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes," +
        "slot_step_minutes,buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) " +
        "VALUES ($1,$2,'Consult','UTC',$3::jsonb,'[]'::jsonb,60,$4,0,0,0,525600)", [tid, id, weekly, step]);
    await tx.query("UPDATE tenants SET name='Corner Clinic' WHERE tenant_id=$1", [fx.a.tenantId]);
  });
  pageId = await seedPage(fx.service, fx.a.tenantId, [rid, fineRid], new Date(START));
  pageIdB = await seedPage(fx.service, fx.b.tenantId, [ridB], new Date(START));
  owner = await seedMember(fx.service, fx.a.tenantId, "owner", new Date(START));
});
afterAll(async () => { await db?.close(); });

describe("confirmation email (BS-3)", () => {
  it("queues one transactional email with valid manage link, replays idempotently and enforces contact/URL rules", async () => {
    const key = randomUUID(), same = { key, email: `${randomUUID().slice(0, 8)}@example.com`, startsAt: nextStart(), name: "Ana Reyes" };
    const made = await vBook(same), [msg] = await confs(made.id);
    expect(msg).toMatchObject({ channel: "email", purpose: "transactional" });
    expect(msg!.subject).toContain("is confirmed");
    for (const part of ["Hi Ana,", "Corner Clinic", "(UTC)"]) expect(msg!.body).toContain(part);
    const t = msg!.body.match(/https:\/\/hub\.example\.com\/manage\/(zsm1_[A-Za-z0-9_-]{70})/)![1]!;
    expect(verifyManageToken({ current: SECRET }, t)).toEqual({
      tenantId: fx.a.tenantId, bookingId: made.id, expiresAt: Math.ceil(Date.parse(made.startsAt) / 1000),
    });
    expect(await manage().open(t)!.view())
      .toMatchObject({ state: "confirmed", businessName: "Corner Clinic", startsAt: made.startsAt, canChange: true });
    const before = await msgs();
    expect([(await vBook(same)).id, await msgs(), (await confs(made.id)).length]).toEqual([made.id, before, 1]);

    const email = `${randomUUID().slice(0, 8)}@example.com`, cid = randomUUID();
    await fx.service((tx) => tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone," +
      "created_at,updated_at) VALUES ($1,$2,'Known Person',$3,'+14155550123',$4,$4)", [fx.a.tenantId, cid, email, new Date(START)]));
    expect((await confs((await vBook({ email })).id))[0]).toMatchObject({ contactId: cid });
    for (const bad of [{ phone: "+14155550123" }, { email: `${randomUUID().slice(0, 8)}@example.invalid` },
      { keys: false }, { base: "http://hub.example.com" }]) expect(await confs((await vBook(bad)).id)).toHaveLength(0);
    const local = await vBook({ keys: false }), linked = await vBook({ keys: false });
    expect(await confirmBooking(runDirect(START, "http://localhost:8787"), fx.a.tenantId, local.id, "booked")).toBe("queued");
    await fx.service((tx) => tx.query(
      "UPDATE intake_items SET status='linked', contact_id=$3, reviewed_at=$4, reviewed_by=$5 WHERE tenant_id=$1 AND id=$2",
      [fx.a.tenantId, linked.intakeItemId, cid, new Date(START), owner]));
    expect(await confirmBooking(runDirect(), fx.a.tenantId, linked.id, "booked")).toBe("queued");
    expect((await confs(linked.id))[0]).toMatchObject({ contactId: cid });
  });

  it("sanitizes greeting and handles started/cancelled/stalled/broken confirmation safely", async () => {
    for (const [name, pat] of [["http://evil.example/verify", /^Hi there,/], ["a@evil.example Bob", /^Hi there,/],
      ["Zoë O'Neil-Smith", /^Hi Zoë,/]] as const) expect((await confs((await vBook({ name })).id))[0]!.body).toMatch(pat);
    const late = await vBook({ keys: false }), gone = await vBook({ keys: false });
    await hFor(gone.id, gone.startsAt).cancel({}, randomUUID());
    expect([await confirmBooking(runDirect(Date.parse(late.startsAt) + 60_000), fx.a.tenantId, late.id, "booked"),
      await confirmBooking(runDirect(), fx.a.tenantId, gone.id, "booked")]).toEqual(["not_confirmed", "not_confirmed"]);
    expect([await confs(late.id), await confs(gone.id)]).toEqual([[], []]);
    const stalled = () => new Promise<never>(() => undefined), t0 = Date.now();
    expect([await confirmBooking(stalled as never, fx.a.tenantId, randomUUID(), "booked", 40),
      await confirmBooking(stalled as never, fx.a.tenantId, randomUUID(), "booked", 0)]).toEqual(["failed", "failed"]);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect([confirmBudget(undefined) > 0, confirmBudget(() => 1000) <= 0, confirmBudget(() => 10_000) > 0]).toEqual([true, true, true]);
    const broken = { ...deps(), bookingKeys: { secret: 12345, publicBaseUrl: BASE } } as unknown as EdgeDependencies;
    const s = nextStart();
    const reply = await createPublicSession(broken, { tenantId: fx.a.tenantId, pageId }).request({
      resourceId: rid, startsAt: s, name: "Quiet", email: `${randomUUID().slice(0, 8)}@example.com`, phone: null,
      notes: null, consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" }, randomUUID());
    expect([reply, await liveAt(rid, s)]).toEqual([expect.objectContaining({ status: "confirmed", startsAt: s }), 1]);
  });
});

describe("token scope, free slots and cancelling (BS-1, BS-2, BS-4..BS-7)", () => {
  it("exposes allowlisted fields, rejects forged/foreign/manual tokens, and expires at start", async () => {
    const made = await vBook(), view = await hFor(made.id, made.startsAt).view();
    expect(Object.keys(view).sort()).toEqual(["businessName", "canChange", "endsAt", "movedTo",
      "serviceName", "slotLengthMinutes", "startsAt", "state", "timeZone"]);
    expect(view).toMatchObject({ serviceName: "Consult", timeZone: "UTC", slotLengthMinutes: 60, movedTo: null,
      endsAt: new Date(Date.parse(made.startsAt) + 3_600_000).toISOString() });
    const t = tok(randomUUID(), "2026-11-02T09:00:00.000Z");
    expect([manage().open(t.slice(0, -1) + (t.endsWith("A") ? "B" : "A")),
      createManageSession(deps(), { current: "z".repeat(40) }, BASE).open(t)]).toEqual([null, null]);

    const range = { from: "2026-11-02T00:00:00.000Z", to: "2026-11-03T00:00:00.000Z" };
    const foreign = manage().open(tok(made.id, made.startsAt, fx.b.tenantId))!;
    for (const op of [() => foreign.view(), () => foreign.cancel({}, randomUUID()),
      () => foreign.reschedule({ startsAt: nextStart() }, randomUUID()), () => foreign.slots(range)]) await expectRej(op(), "NotFound");
    const madeB = await vBook({ tid: fx.b.tenantId, page: pageIdB, res: ridB, startsAt: "2026-12-01T09:00:00.000Z" });
    const cross = manage().open(tok(madeB.id, madeB.startsAt, fx.a.tenantId))!;
    await expectRej(cross.view(), "NotFound"); await expectRej(cross.cancel({}, randomUUID()), "NotFound");
    expect((await manage().open(tok(madeB.id, madeB.startsAt, fx.b.tenantId))!.view()).state).toBe("confirmed");
    const hand = (await createSession(deps(), { tenantId: fx.a.tenantId, actorId: owner })
      .createBooking({ resourceId: rid, startsAt: nextStart() }, randomUUID())).result;
    const hHand = hFor(hand.id, hand.startsAt);
    await expectRej(hHand.view(), "NotFound"); await expectRej(hHand.cancel({}, randomUUID()), "NotFound");
    const late = hFor(made.id, made.startsAt, Date.parse(made.startsAt));
    expect(late.expired).toBe(true);
    for (const op of [() => late.view(), () => late.cancel({}, randomUUID()),
      () => late.reschedule({ startsAt: nextStart() }, randomUUID()), () => late.slots(range)])
      await expectRej(op(), "Conflict", "link_expired");
    expect([(await row(made.id)).status, (await row(hand.id)).status]).toEqual(["confirmed", "confirmed"]);
  });

  it("offers own slots minus self, cancels with manage: key, replays, enforces too_late and read-only plan", async () => {
    const made = await vBook(), d = made.startsAt.slice(0, 10), h = hFor(made.id, made.startsAt);
    const range = { from: `${d}T00:00:00.000Z`, to: `${d}T23:00:00.000Z` }, sl = await h.slots(range);
    expect([sl.resourceId, sl.slots.length > 0, sl.slots.map((s) => s.startsAt).includes(made.startsAt)]).toEqual([rid, true, false]);
    await expectRej(h.slots({ ...range, resourceId: rid }), "ValidationFailed");
    for (const b of [{ bookingId: made.id }, { tenantId: fx.a.tenantId }, { reason: "x" }, [], "x", null])
      await expectRej(h.cancel(b, randomUUID()), "ValidationFailed");
    for (const k of [undefined, "", "not-a-uuid", 7]) await expectRej(h.cancel({}, k), "ValidationFailed");
    const ev0 = await msgs(), key = randomUUID(), view = await h.cancel({}, key);
    expect(view).toMatchObject({ state: "cancelled", canChange: false });
    expect(await row(made.id)).toMatchObject({ status: "cancelled", cancelled_by: null, cancel_reason: "Cancelled by the customer" });
    expect([await msgs(), await liveAt(rid, made.startsAt)]).toEqual([ev0, 0]);
    expect(await vBook({ startsAt: made.startsAt })).toMatchObject({ startsAt: made.startsAt });
    const cancelledAt = (await row(made.id)).cancelled_at!.toISOString();
    expect([await h.cancel({}, key), (await h.cancel({}, randomUUID())).state]).toEqual([view, "cancelled"]);
    expect((await row(made.id)).cancelled_at!.toISOString()).toBe(cancelledAt);
    expect((await fx.service((tx) => tx.query<{ action_type: string }>(
      "SELECT action_type FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
      [fx.a.tenantId, `manage:${made.id}:${key}`]))).rows.map((r) => r.action_type)).toEqual(["booking.self_cancel"]);
    await expectRej(h.slots(range), "Conflict", "not_changeable");

    const started = await vBook();
    for (const [off, actionType, payload] of [
      [60_000, SELF_CANCEL_ACTION, { bookingId: started.id }],
      [60_000, SELF_RESCHEDULE_ACTION, { bookingId: started.id, newBookingId: randomUUID(), startsAt: nextStart() }],
      [3 * 3_600_000, SELF_CANCEL_ACTION, { bookingId: started.id }],
    ] as const) await expectRej(runDirect(Date.parse(started.startsAt) + off)({
      actionType, target: { tenantId: fx.a.tenantId, type: "booking", id: started.id },
      approvalReference: { tenantId: fx.a.tenantId, id: randomUUID() },
      idempotencyKey: `manage:${started.id}:${randomUUID()}`, payload: { ...payload },
    }), "Conflict", "too_late");
    expect((await row(started.id)).status).toBe("confirmed");
    const cancelling = await vBook(), moving = await vBook();
    await db.pool.query("INSERT INTO tenant_plans (tenant_id,status,read_only_after,created_at,updated_at) " +
      "VALUES ($1,'none',$2,now(),now()) ON CONFLICT (tenant_id) DO UPDATE SET read_only_after=$2",
    [fx.a.tenantId, new Date(START - 86_400_000)]);
    try {
      await expectRej(hFor(moving.id, moving.startsAt).reschedule({ startsAt: nextStart() }, randomUUID()), "Conflict", "plan_read_only");
      expect((await hFor(cancelling.id, cancelling.startsAt).cancel({}, randomUUID())).state).toBe("cancelled");
    } finally { await db.pool.query("DELETE FROM tenant_plans WHERE tenant_id=$1", [fx.a.tenantId]); }
  });
});

describe("rescheduling and storage (BS-8, BS-11)", () => {
  it("moves atomically, chains links across two moves, emits booking.created and replays idempotently", async () => {
    const made = await vBook(), t1 = nextStart(), h = hFor(made.id, made.startsAt), key = randomUUID();
    const first = await h.reschedule({ startsAt: t1 }, key);
    expect((await h.reschedule({ startsAt: t1 }, key)).token).toBe(first.token);
    await expectRej(h.reschedule({ startsAt: nextStart() }, key), "IdempotencyConflict");
    expect(first.view).toMatchObject({ state: "confirmed", startsAt: t1, canChange: true });
    const ref = verifyManageToken({ current: SECRET }, first.token)!;
    expect(ref).toMatchObject({ tenantId: fx.a.tenantId, expiresAt: Math.ceil(Date.parse(t1) / 1000) });
    expect(await row(made.id)).toMatchObject({ status: "cancelled", cancelled_by: null, cancel_reason: "Rescheduled by the customer" });
    expect(await row(ref.bookingId)).toMatchObject({ status: "confirmed", source: "website",
      intake_item_id: made.intakeItemId, rescheduled_from: made.id, resource_id: rid });
    const [em] = await confs(ref.bookingId);
    expect([(em!.subject ?? "").includes("is moved to"), em!.body.includes(`/manage/${first.token}`)]).toEqual([true, true]);
    const second = await manage().open(first.token)!.reschedule({ startsAt: nextStart() }, randomUUID());
    const seen = await h.view(), created = verifyManageToken({ current: SECRET }, second.token)!.bookingId;
    expect(seen).toMatchObject({ state: "moved", movedTo: { startsAt: second.view.startsAt } });
    expect(verifyManageToken({ current: SECRET }, seen.movedTo!.token)!.bookingId).toBe(created);
    const evs = await fx.service(async (tx) => {
      const rs = (await tx.query<{ tenant_id: string; id: string; event_type: string; payload: unknown; created_at: Date }>(
        "SELECT tenant_id, id, event_type, payload, created_at FROM outbox WHERE tenant_id=$1 " +
        "AND event_type='booking.self_reschedule' AND payload->'result'->'booking'->>'id'=$2", [fx.a.tenantId, created])).rows;
      return (await Promise.all(rs.map((r) => businessEvents(tx, r)))).flat();
    });
    expect(evs).toEqual([expect.objectContaining({ type: "booking.created",
      data: expect.objectContaining({ bookingId: created, source: "website",
        intakeItemId: made.intakeItemId, startsAt: second.view.startsAt }) })]);
  });

  it("handles same_time, rollback, overlapping move, concurrent race, cancelled refusal and FK/key guards", async () => {
    const made = await vBook(), taken = await vBook(), h = hFor(made.id, made.startsAt);
    await expectRej(h.reschedule({ startsAt: made.startsAt }, randomUUID()), "Conflict", "same_time");
    await expectRej(h.reschedule({ startsAt: taken.startsAt }, randomUUID()), "Conflict", "slot_unavailable");
    for (const s of ["2026-11-02T03:00:00.000Z", "2026-10-01T09:00:00.000Z"])
      expect(await rejection(h.reschedule({ startsAt: s }, randomUUID()))).toBeInstanceOf(ActionError);
    for (const b of [{}, { startsAt: "tomorrow" }, { startsAt: nextStart(), resourceId: rid },
      { startsAt: nextStart(), tenantId: fx.a.tenantId }, null]) await expectRej(h.reschedule(b, randomUUID()), "ValidationFailed");
    expect(await row(made.id)).toMatchObject({ status: "confirmed", cancel_reason: null, cancelled_at: null });
    expect((await fx.service((tx) => tx.query("SELECT 1 FROM bookings WHERE tenant_id=$1 AND rescheduled_from=$2",
      [fx.a.tenantId, made.id]))).rowCount).toBe(0);
    const fine = await vBook({ res: fineRid, startsAt: "2026-12-07T10:00:00.000Z" });
    expect((await hFor(fine.id, fine.startsAt).reschedule({ startsAt: "2026-12-07T10:30:00.000Z" }, randomUUID())).view)
      .toMatchObject({ state: "confirmed", startsAt: "2026-12-07T10:30:00.000Z" });
    expect([await liveAt(fineRid, fine.startsAt), await liveAt(fineRid, "2026-12-07T10:30:00.000Z")]).toEqual([0, 1]);
    const [r1, r2] = [await vBook(), await vBook()], target = nextStart();
    const res = await Promise.allSettled([hFor(r1.id, r1.startsAt).reschedule({ startsAt: target }, randomUUID()),
      hFor(r2.id, r2.startsAt).reschedule({ startsAt: target }, randomUUID())]);
    expect(res.filter((e) => e.status === "fulfilled")).toHaveLength(1);
    expect((res.find((e) => e.status === "rejected") as PromiseRejectedResult).reason)
      .toMatchObject({ code: "Conflict", details: { reason: "slot_unavailable" } });
    const [win, lose] = res[0]!.status === "fulfilled" ? [r1, r2] : [r2, r1];
    expect([await liveAt(rid, target), (await row(win.id)).status, (await row(lose.id)).status]).toEqual([1, "cancelled", "confirmed"]);
    const gone = await vBook(), hG = hFor(gone.id, gone.startsAt);
    await hG.cancel({}, randomUUID());
    await expectRej(hG.reschedule({ startsAt: nextStart() }, randomUUID()), "Conflict", "not_changeable");

    const madeB = await vBook({ tid: fx.b.tenantId, page: pageIdB, res: ridB, startsAt: "2026-12-02T09:00:00.000Z" });
    const clash = async (from: string) => {
      try { await fx.service((tx) => tx.query("UPDATE bookings SET rescheduled_from=$3 WHERE tenant_id=$1 AND id=$2",
        [fx.a.tenantId, made.id, from])); } catch (e) { return (e as { constraint?: string }).constraint; }
      return undefined;
    };
    expect([await clash(made.id), await clash(randomUUID()), await clash(madeB.id)])
      .toEqual(["bookings_rescheduled_from_other", "bookings_rescheduled_from_fk", "bookings_rescheduled_from_fk"]);
    expect([idempotencyKeySchema.safeParse(`manage:${randomUUID()}:${randomUUID()}`).success,
      idempotencyKeySchema.safeParse(`confirm:${randomUUID()}`).success,
      idempotencyKeySchema.safeParse(randomUUID()).success]).toEqual([false, false, true]);
  });
});
