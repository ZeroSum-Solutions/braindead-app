import { describe, expect, it } from "vitest";
import { ApiError, isSlotTaken, isStaleRevision } from "../src/lib/api/errors";
import { DEMO_PIPELINE, REPAIR_ID, SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { demoKit, DEMO_WEEK, fail } from "./dashboard-kit";

describe("demo adapter", () => {
  it("lists/books slots and enforces overlap, concurrency, idempotency, and open hours", async () => {
    const { api, key } = demoKit();
    const { slots, timeZone, zone } = await api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK });
    expect([timeZone, zone, slots.length > 10, slots[0]]).toEqual([
      "America/New_York", "America/New_York", true,
      expect.objectContaining({ startsAt: "2026-10-20T14:00:00.000Z", localStart: "2026-10-20T10:00:00" }),
    ]);
    const booked = (await api.listBookings({ resourceId: SHOWROOM_ID, from: DEMO_WEEK.from, to: DEMO_WEEK.to })).items;
    expect(booked.every((b) => !slots.some((s) => s.startsAt === b.startsAt))).toBe(true);

    const slot = (await api.getSlots({ resourceId: REPAIR_ID, ...DEMO_WEEK })).slots[0]!;
    const rec = await api.createBooking({ resourceId: REPAIR_ID, startsAt: slot.startsAt }, key());
    expect(rec).toMatchObject({ resourceId: REPAIR_ID, startsAt: slot.startsAt, endsAt: slot.endsAt, status: "confirmed" });
    expect(Date.parse(rec.occupiedEndsAt) - Date.parse(rec.endsAt)).toBe(rec.bufferAfterMinutes * 60000);
    expect((await api.getSlots({ resourceId: REPAIR_ID, ...DEMO_WEEK })).slots.some((s) => s.startsAt === slot.startsAt)).toBe(false);

    api.bookAsSomeoneElse(SHOWROOM_ID, slots[0]!.startsAt);
    const taken = await fail(api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[0]!.startsAt }, key()));
    expect(taken).toBeInstanceOf(ApiError);
    expect(taken).toMatchObject({ kind: "conflict", status: 409, code: "Conflict", reason: "overlap" });
    expect([isSlotTaken(taken), taken?.message]).toEqual([true, "That time was just taken."]);
    const race = await Promise.allSettled([
      api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[2]!.startsAt }, key()),
      api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[2]!.startsAt }, key()),
    ]);
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((race.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ kind: "conflict" });
    const input = { resourceId: SHOWROOM_ID, startsAt: slots[1]!.startsAt };
    const first = await api.createBooking(input, { idempotencyKey: "k-1" });
    expect(await api.createBooking(input, { idempotencyKey: "k-1" })).toEqual(first);
    await expect(api.createBooking({ ...input, startsAt: slots[3]!.startsAt }, { idempotencyKey: "k-1" }))
      .rejects.toMatchObject({ kind: "conflict", code: "Conflict", reason: "idempotency_key_reused" });
    await expect(api.createBooking({ resourceId: SHOWROOM_ID, startsAt: "2026-10-19T07:00:00.000Z" }, key()))
      .rejects.toMatchObject({ kind: "conflict", status: 409, reason: "slot_unavailable" });
  });

  it("handles CRM dedupe/search/validation, deal moves/CAS, lost responses, offline, missing keys, and intake", async () => {
    const { api, key } = demoKit();
    const before = (await api.listContacts()).items.length;
    const dup = await api.createOrFindContact({ displayName: "M.", email: "  Marguerite.Okafor@EXAMPLE.com ", phone: null }, key());
    expect([dup.created, dup.contact.displayName, (await api.listContacts()).items.length]).toEqual([false, "Marguerite Okafor", before]);
    const created = await api.createOrFindContact(
      { displayName: "Lior Benzaquen", email: "lior.b@example.com", phone: "+1 (646) 555-0177" }, key());
    const found = await api.listContacts({ search: "benzaq" });
    expect([created.created, created.contact.phone, found.items.map((i) => i.id), found.nextCursor])
      .toEqual([true, "+16465550177", [created.contact.id], null]);
    await expect(api.createOrFindContact({ displayName: "No details", email: null, phone: null }, key()))
      .rejects.toMatchObject({ kind: "validation" });
    expect(await fail(api.createOrFindContact({ displayName: null, email: "not-an-email", phone: null }, key())))
      .toMatchObject({ kind: "validation", status: 400, code: "ValidationFailed", field: "email" });

    const [deal] = (await api.listDeals()).items;
    const moved = await api.moveDealStage({ dealId: deal!.id, pipelineId: DEMO_PIPELINE.id,
      stageId: DEMO_PIPELINE.stages[4]!.id, expectedRevision: deal!.revision }, key());
    expect([moved.stageId, moved.revision]).toEqual([DEMO_PIPELINE.stages[4]!.id, deal!.revision + 1]);
    api.editDealElsewhere(deal!.id);
    const stale = await fail(api.moveDealStage({ dealId: deal!.id, pipelineId: DEMO_PIPELINE.id,
      stageId: DEMO_PIPELINE.stages[1]!.id, expectedRevision: moved.revision }, key()));
    expect(stale).toMatchObject({ kind: "conflict", status: 409, code: "Conflict",
      details: { reason: "stale_revision", currentRevision: moved.revision + 1 } });
    expect(isStaleRevision(stale)).toBe(true);

    const kLost = demoKit(), startsAt = (await kLost.api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK })).slots[0]!.startsAt;
    kLost.api.loseNextResponse();
    expect(await fail(kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k1" })))
      .toMatchObject({ kind: "network" });
    expect((await kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k1" })).startsAt).toBe(startsAt);
    expect(isSlotTaken(await fail(kLost.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "k2" })))).toBe(true);
    expect(kLost.api.writeLog().map((w) => [w.operation, w.idempotencyKey, w.outcome])).toEqual([
      ["booking.create", "k1", "applied"], ["booking.create", "k1", "replayed"], ["booking.create", "k2", "rejected"]]);
    const clean = demoKit(); clean.api.setOffline(true);
    await expect(clean.api.listDeals()).rejects.toMatchObject({ kind: "network" });
    await expect(clean.api.createOrFindContact({ displayName: null, email: "a@example.com", phone: null }, key()))
      .rejects.toMatchObject({ kind: "network" });
    clean.api.setOffline(false);
    // @ts-expect-error: caller must pass an Idempotency-Key.
    await expect(clean.api.createBooking({ resourceId: SHOWROOM_ID, startsAt })).rejects.toBeInstanceOf(TypeError);
    await expect(clean.api.createBooking({ resourceId: SHOWROOM_ID, startsAt }, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect(clean.api.writeLog()).toEqual([]);

    const website = (await api.listBookings()).items.filter((b) => b.source === "website");
    expect([website.length, website.map((b) => b.customer?.status).sort(),
      website.find((b) => b.customer?.status === "new_contact")?.customer?.name]).toEqual([
      5, ["linked", "linked", "new_contact", "possible_match", "possible_match"], "Linnea Castellanos"]);
    expect(website.find((b) => b.customer?.status === "linked" && b.customer.name === "Noor Haddad")).toBeDefined();
    const pending = (await api.listIntakeItems({ status: "possible_match" })).items;
    const item = pending.find((r) => r.submitted.name === "M. Okafor")!, cid = item.matchedContactIds[0]!;
    const cb = await api.getContact(cid); expect(cb.consent.sms?.status).toBe("denied");
    expect(await api.linkIntakeItem({ itemId: item.id, contactId: cid }, key())).toMatchObject({ status: "linked", contactId: cid });
    const ca = await api.getContact(cid);
    expect([ca.consent, ca.displayName, (await api.listBookings()).items.find((r) => r.intakeItemId === item.id)?.customer])
      .toEqual([cb.consent, cb.displayName, { contactId: cid, name: cb.displayName, status: "linked" }]);
    expect(await fail(api.rejectIntakeItem(item.id, key()))).toMatchObject({ reason: "already_reviewed" });
    const left = (await api.listIntakeItems({ status: "possible_match" })).items;
    await api.rejectIntakeItem(left[0]!.id, key());
    expect([(await api.listIntakeItems({ status: "possible_match" })).items.length, await api.listBookingPages()])
      .toEqual([left.length - 1, [expect.objectContaining({ published: true })]]);
  });
});
