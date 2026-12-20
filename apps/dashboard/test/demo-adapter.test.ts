// Demo adapter: slots/bookings, CRM/deals, intake, cancel, customer link, and outcomes (B-29..B-46, BC-2..BC-6).
import { describe, expect, it } from "vitest";
import { bookingContactResultSchema, cancelBookingResultSchema, setBookingOutcomeResultSchema } from "@zs/contracts";
import { ApiError, isSlotTaken, isStaleRevision } from "../src/lib/api/errors";
import { DEMO_PIPELINE, REPAIR_ID, SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { demoKit, DEMO_NOW, DEMO_WEEK, expectFail, expectFails, fail, MISSING_ID } from "./dashboard-kit";

const STARTED = "b8c2d4e6-1a3f-4b5c-9d7e-000000000010", UPCOMING = "b8c2d4e6-1a3f-4b5c-9d7e-000000000004";
const listed = async (api: ReturnType<typeof demoKit>["api"], status?: "confirmed" | "cancelled" | "all") =>
  (await api.listBookings({ resourceId: SHOWROOM_ID, ...(status ? { status } : {}) })).items.map((i) => i.id);
const outcomeOf = async (api: ReturnType<typeof demoKit>["api"], id: string) =>
  (await api.listBookings({ status: "all" })).items.find((i) => i.id === id)?.outcome;

describe("demo adapter", () => {
  it("lists/books slots, enforces overlap/concurrency/idempotency, CRM/deals/CAS, offline, and intake", async () => {
    const { api, key } = demoKit(), { slots, timeZone, zone } = await api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK });
    const book = (r: string, s: string, k = key()) => api.createBooking({ resourceId: r, startsAt: s }, k);
    const booked = (await api.listBookings({ resourceId: SHOWROOM_ID, from: DEMO_WEEK.from, to: DEMO_WEEK.to })).items;
    const slot = (await api.getSlots({ resourceId: REPAIR_ID, ...DEMO_WEEK })).slots[0]!, rec = await book(REPAIR_ID, slot.startsAt);
    expect([timeZone, zone, slots.length > 10, slots[0], booked.every((b) => !slots.some((s) => s.startsAt === b.startsAt)),
      Date.parse(rec.occupiedEndsAt) - Date.parse(rec.endsAt),
      (await api.getSlots({ resourceId: REPAIR_ID, ...DEMO_WEEK })).slots.some((s) => s.startsAt === slot.startsAt)]).toEqual([
      "America/New_York", "America/New_York", true,
      expect.objectContaining({ startsAt: "2026-10-20T14:00:00.000Z", localStart: "2026-10-20T10:00:00" }), true,
      rec.bufferAfterMinutes * 60000, false]);
    expect(rec).toMatchObject({ resourceId: REPAIR_ID, startsAt: slot.startsAt, endsAt: slot.endsAt, status: "confirmed" });
    api.bookAsSomeoneElse(SHOWROOM_ID, slots[0]!.startsAt);
    const taken = await fail(book(SHOWROOM_ID, slots[0]!.startsAt));
    expect(taken).toBeInstanceOf(ApiError);
    expect(taken).toMatchObject({ kind: "conflict", status: 409, code: "Conflict", reason: "overlap" });
    const race = await Promise.allSettled([book(SHOWROOM_ID, slots[2]!.startsAt), book(SHOWROOM_ID, slots[2]!.startsAt)]);
    expect([isSlotTaken(taken), taken?.message, race.filter((r) => r.status === "fulfilled").length])
      .toEqual([true, "That time was just taken.", 1]);
    expect((race.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ kind: "conflict" });
    const first = await book(SHOWROOM_ID, slots[1]!.startsAt, { idempotencyKey: "k-1" });
    expect(await book(SHOWROOM_ID, slots[1]!.startsAt, { idempotencyKey: "k-1" })).toEqual(first);
    await expectFails([
      [book(SHOWROOM_ID, slots[3]!.startsAt, { idempotencyKey: "k-1" }),
        { kind: "conflict", code: "Conflict", reason: "idempotency_key_reused" }],
      [book(SHOWROOM_ID, "2026-10-19T07:00:00.000Z"), { kind: "conflict", status: 409, reason: "slot_unavailable" }],
      [api.createOrFindContact({ displayName: "No details", email: null, phone: null }, key()), { kind: "validation" }],
      [api.createOrFindContact({ displayName: null, email: "not-an-email", phone: null }, key()),
        { kind: "validation", status: 400, code: "ValidationFailed", field: "email" }],
    ]);

    const before = (await api.listContacts()).items.length;
    const dup = await api.createOrFindContact({ displayName: "M.", email: "  Marguerite.Okafor@EXAMPLE.com ", phone: null }, key());
    const created = await api.createOrFindContact(
      { displayName: "Lior Benzaquen", email: "lior.b@example.com", phone: "+1 (646) 555-0177" }, key());
    const found = await api.listContacts({ search: "benzaq" }), [deal] = (await api.listDeals()).items;
    const moved = await api.moveDealStage({ dealId: deal!.id, pipelineId: DEMO_PIPELINE.id,
      stageId: DEMO_PIPELINE.stages[4]!.id, expectedRevision: deal!.revision }, key());
    api.editDealElsewhere(deal!.id);
    const stale = await fail(api.moveDealStage({ dealId: deal!.id, pipelineId: DEMO_PIPELINE.id,
      stageId: DEMO_PIPELINE.stages[1]!.id, expectedRevision: moved.revision }, key()));
    expect(stale).toMatchObject({ kind: "conflict", status: 409, code: "Conflict",
      details: { reason: "stale_revision", currentRevision: moved.revision + 1 } });
    expect([dup.created, dup.contact.displayName, (await api.listContacts()).items.length, created.created, created.contact.phone,
      found.items.map((i) => i.id), found.nextCursor, moved.stageId, moved.revision, isStaleRevision(stale)])
      .toEqual([false, "Marguerite Okafor", before + 1, true, "+16465550177", [created.contact.id], null,
        DEMO_PIPELINE.stages[4]!.id, deal!.revision + 1, true]);

    const kLost = demoKit(), startsAt = (await kLost.api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK })).slots[0]!.startsAt;
    kLost.api.loseNextResponse();
    await expectFail(kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k1" }), { kind: "network" });
    expect([(await kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k1" })).startsAt,
      isSlotTaken(await fail(kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k2" }))),
      kLost.api.writeLog().map((w) => [w.operation, w.idempotencyKey, w.outcome])])
      .toEqual([startsAt, true, [["booking.create", "k1", "applied"], ["booking.create", "k1", "replayed"],
        ["booking.create", "k2", "rejected"]]]);
    const clean = demoKit(); clean.api.setOffline(true);
    await expectFails([[clean.api.listDeals(), { kind: "network" }],
      [clean.api.createOrFindContact({ displayName: null, email: "a@example.com", phone: null }, key()), { kind: "network" }]]);
    clean.api.setOffline(false);
    // @ts-expect-error: caller must pass an Idempotency-Key.
    await expect(clean.api.createBooking({ resourceId: SHOWROOM_ID, startsAt })).rejects.toBeInstanceOf(TypeError);
    await expect(clean.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect(clean.api.writeLog()).toEqual([]);

    const website = (await api.listBookings()).items.filter((b) => b.source === "website");
    const pending = (await api.listIntakeItems({ status: "possible_match" })).items;
    const item = pending.find((r) => r.submitted.name === "M. Okafor")!, cid = item.matchedContactIds[0]!, cb = await api.getContact(cid);
    expect(await api.linkIntakeItem({ itemId: item.id, contactId: cid }, key())).toMatchObject({ status: "linked", contactId: cid });
    const ca = await api.getContact(cid);
    await expectFail(api.rejectIntakeItem(item.id, key()), { reason: "already_reviewed" });
    const left = (await api.listIntakeItems({ status: "possible_match" })).items;
    await api.rejectIntakeItem(left[0]!.id, key());
    expect([website.length, website.map((b) => b.customer?.status).sort(),
      website.find((b) => b.customer?.status === "new_contact")?.customer?.name,
      Boolean(website.find((b) => b.customer?.status === "linked" && b.customer.name === "Noor Haddad")),
      cb.consent.sms?.status, ca.consent, ca.displayName,
      (await api.listBookings()).items.find((r) => r.intakeItemId === item.id)?.customer,
      (await api.listIntakeItems({ status: "possible_match" })).items.length, await api.listBookingPages()]).toEqual([
      5, ["linked", "linked", "new_contact", "possible_match", "possible_match"], "Linnea Castellanos", true, "denied",
      cb.consent, cb.displayName, { contactId: cid, name: cb.displayName, status: "linked" },
      left.length - 1, [expect.objectContaining({ published: true })]]);
  });

  it("cancels, links/unlinks customers, and marks outcomes (B-29..B-46, BC-2..BC-6)", async () => {
    const { api, clock, key, bookFree } = demoKit(), booking = await bookFree();
    const cancel = (b: string, extra: Record<string, unknown> = {}, k = key()) => api.cancelBooking({ bookingId: b, ...extra }, k);
    const link = (b: string, c: string, r: number, k = key()) =>
      api.linkBookingContact({ bookingId: b, contactId: c, expectedRevision: r }, k);
    const unlink = (b: string, r: number, k = key()) => api.unlinkBookingContact({ bookingId: b, expectedRevision: r }, k);
    const mark = (b: string, outcome: "completed" | "no_show", k = key()) => api.setBookingOutcome({ bookingId: b, outcome }, k);

    expect(await listed(api)).toContain(booking.id);
    expect(cancelBookingResultSchema.parse(await cancel(booking.id, { reason: "Owner away" })))
      .toMatchObject({ booking: { id: booking.id, status: "cancelled" }, reason: "Owner away", customerNotice: "no_customer" });
    expect([await listed(api), await listed(api, "cancelled"), await listed(api, "all")])
      .toEqual([expect.not.arrayContaining([booking.id]), expect.arrayContaining([booking.id]), expect.arrayContaining([booking.id])]);
    expect(await api.getBooking(booking.id)).toMatchObject({ cancellationReason: "Owner away" });
    expect((await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: booking.startsAt }, key())).id).not.toBe(booking.id);
    const item = (await api.listIntakeItems({})).items.find((r) => r.booking)!;
    await cancel(item.booking!.id, { notifyCustomer: false });
    expect((await api.listIntakeItems({})).items.find((r) => r.id === item.id)?.booking).toBeNull();
    const b2 = await bookFree(), same = key(), first = await cancel(b2.id.toUpperCase(), {}, same);
    expect(await cancel(b2.id, { reason: null, notifyCustomer: true }, same)).toEqual(first);
    expect(await cancel(b2.id, { reason: "Later" }))
      .toMatchObject({ customerNotice: "already_cancelled", reason: null, cancelledAt: first.cancelledAt });
    const contact = (await api.listContacts({})).items.find((i) => i.email)!;
    const { slots } = await api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK });
    const [one, two, three] = await Promise.all([1, 3, 5].map((i) =>
      api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[i]!.startsAt }, key())));
    for (const b of [one!, two!]) await link(b.id, contact.id, 0);
    const { contact: ph } = await api.createOrFindContact(
      { displayName: "Placeholder", email: "nobody@placeholder.invalid", phone: null }, key());
    await link(three!.id, ph.id, 0);
    const b3 = await bookFree(), cutoff = new Date(Math.max(Date.parse(b3.endsAt), DEMO_NOW.getTime()) + 60_000).toISOString();
    const later = demoKit(new Date(cutoff)), old = (await later.api.listBookings({})).items.find((i) => i.endsAt < cutoff)!;
    await expectFails([
      [cancel(b2.id, { reason: "Other" }, same), { details: { reason: "idempotency_key_reused" } }],
      [later.api.cancelBooking({ bookingId: old.id }, key()), { kind: "conflict", details: { reason: "booking_over" } }],
      [cancel(b3.id, { reason: "x".repeat(501) }), { kind: "validation" }], [cancel(MISSING_ID), { kind: "not_found" }],
    ]);
    expect([(await cancel(one!.id)).customerNotice, (await cancel(two!.id, { notifyCustomer: false })).customerNotice,
      (await cancel(three!.id)).customerNotice, (await api.getBooking(b3.id)).status]).toEqual(["queued", "off", "no_email", "confirmed"]);

    const bk = await bookFree(), [c1, c2] = (await api.listContacts({})).items;
    const expC = { contactId: c1!.id, name: c1!.displayName, status: "linked" };
    expect(await api.getBooking(bk.id)).toMatchObject({ customer: null, customerRevision: 0 });
    expect(bookingContactResultSchema.parse(await link(bk.id, c1!.id, 0))).toEqual({ bookingId: bk.id, customer: expC, revision: 1 });
    expect(await api.getBooking(bk.id)).toMatchObject({ customerRevision: 1, customer: { contactId: c1!.id } });
    expect([(await api.listBookings({ resourceId: SHOWROOM_ID })).items.find((i) => i.id === bk.id)?.customer,
      (await link(bk.id, c1!.id, 1)).revision]).toEqual([expC, 1]);
    await expectFail(link(bk.id, c2!.id, 0), { kind: "conflict", status: 409, details: { reason: "stale_revision", currentRevision: 1 } });
    expect(await unlink(bk.id, 1)).toEqual({ bookingId: bk.id, customer: null, revision: 2 });
    expect(await api.getBooking(bk.id)).toMatchObject({ customer: null, customerRevision: 2 });
    expect((await unlink(bk.id, 2)).revision).toBe(2);
    await expectFail(link(bk.id, c2!.id, 1), { details: { reason: "stale_revision", currentRevision: 2 } });
    expect((await link(bk.id, c2!.id, 2)).revision).toBe(3);
    const all = (await api.listBookings({})).items;
    const labelled = all.find((i) => i.source === "owner" && i.contactName)!, web = all.find((i) => i.source === "website")!;
    await link(labelled.id, c1!.id, 0);
    expect((await api.listBookings({ contactId: c1!.id })).items.find((i) => i.id === labelled.id)?.contactName).toBeNull();
    await unlink(labelled.id, 1);
    expect([(await api.listBookings({ contactId: c1!.id })).items.map((i) => i.id).includes(labelled.id),
      (await api.listBookings({})).items.find((i) => i.id === labelled.id)?.contactName]).toEqual([false, null]);
    await expectFails([
      [link(web.id, c1!.id, 0), { kind: "conflict", details: { reason: "intake_booking" } }],
      [link(MISSING_ID, c1!.id, 0), { kind: "not_found" }], [link(bk.id, MISSING_ID, 0), { kind: "not_found" }],
      [api.getBooking(MISSING_ID), { kind: "not_found" }],
    ]);
    const bl = await bookFree(), lk = key();
    api.failNextBookingLink(); await expectFail(link(bl.id, c1!.id, 0, lk), { kind: "network" });
    expect(await api.getBooking(bl.id)).toMatchObject({ customer: null, customerRevision: 0 });
    const oneL = await link(bl.id, c1!.id, 0, lk); expect(await link(bl.id, c1!.id, 0, lk)).toEqual(oneL);
    expect(api.writeLog().filter((w) => w.operation === "booking.contact.link" && w.idempotencyKey === lk.idempotencyKey)
      .map((w) => w.outcome)).toEqual(["applied", "replayed"]);
    await expectFail(link(bl.id, c2!.id, 0, lk), { details: { reason: "idempotency_key_reused" } });
    const br = await bookFree(); api.raceNextBookingLink();
    await expectFail(link(br.id, c1!.id, 0), { details: { reason: "stale_revision", currentRevision: 1 } });
    const now = await api.getBooking(br.id);
    expect([now.customerRevision, now.customer?.contactId !== c1!.id, (await link(br.id, c1!.id, now.customerRevision)).revision])
      .toEqual([1, true, 2]);

    expect([await outcomeOf(api, STARTED), (await api.getBooking(STARTED)).outcome]).toEqual([undefined, undefined]);
    const done = setBookingOutcomeResultSchema.parse(await mark(STARTED, "completed"));
    expect(done).toMatchObject({ booking: { id: STARTED, status: "confirmed" }, outcome: "completed", changed: true });
    expect(await api.getBooking(STARTED)).toMatchObject({ outcome: "completed", outcomeAt: done.outcomeAt });
    expect(await mark(STARTED.toUpperCase(), "completed"))
      .toMatchObject({ outcome: "completed", changed: false, outcomeAt: done.outcomeAt });
    const ok2 = key(), swapped = await mark(STARTED, "no_show", ok2);
    expect(swapped).toMatchObject({ outcome: "no_show", changed: true });
    expect([await outcomeOf(api, STARTED), await mark(STARTED, "no_show", ok2)]).toEqual(["no_show", swapped]);
    await expectFails([
      [mark(STARTED, "completed", ok2), { kind: "conflict", details: { reason: "idempotency_key_reused" } }],
      [mark(UPCOMING, "completed"), { kind: "conflict", details: { reason: "booking_not_started" } }],
    ]);
    expect(await outcomeOf(api, UPCOMING)).toBeUndefined();
    clock.at = new Date("2026-10-19T14:45:00.000Z");
    expect(await mark(UPCOMING, "no_show")).toMatchObject({ outcome: "no_show" });
    await cancel(UPCOMING, { notifyCustomer: false });
    expect([await outcomeOf(api, UPCOMING), (await api.getBooking(UPCOMING)).outcome, (await api.getBooking(UPCOMING)).status])
      .toEqual([undefined, undefined, "cancelled"]);
    await expectFails([
      [mark(UPCOMING, "completed"), { kind: "conflict", details: { reason: "booking_cancelled" } }],
      [mark(STARTED, "unknown" as never), { kind: "validation" }],
      [mark("not-an-id", "completed"), { kind: "validation" }], [mark(MISSING_ID, "completed"), { kind: "not_found" }],
    ]);
  });
});
