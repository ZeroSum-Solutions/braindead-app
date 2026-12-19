// booking.md B-29..B-35, D-1: booking cancel rules in the demo adapter.
import { describe, expect, it } from "vitest";
import { cancelBookingResultSchema } from "@zs/contracts";
import { SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { demoKit, DEMO_NOW, DEMO_WEEK, fail, MISSING_ID } from "./dashboard-kit";

const listed = async (api: ReturnType<typeof demoKit>["api"], status?: "confirmed" | "cancelled" | "all") =>
  (await api.listBookings({ resourceId: SHOWROOM_ID, ...(status ? { status } : {}) })).items.map((i) => i.id);

describe("demo adapter: cancelling a booking", () => {
  it("moves off default list, frees slot, clears intake, replays canonically, and notifies (B-29..B-32, D-1)", async () => {
    const { api, key, bookFree } = demoKit(), booking = await bookFree();
    expect(await listed(api)).toContain(booking.id);
    const done = cancelBookingResultSchema.parse(await api.cancelBooking({ bookingId: booking.id, reason: "Owner away" }, key()));
    expect(done).toMatchObject({ booking: { id: booking.id, status: "cancelled" }, reason: "Owner away", customerNotice: "no_customer" });
    expect([await listed(api), await listed(api, "cancelled"), await listed(api, "all")])
      .toEqual([expect.not.arrayContaining([booking.id]), expect.arrayContaining([booking.id]), expect.arrayContaining([booking.id])]);
    expect(await api.getBooking(booking.id)).toMatchObject({ cancellationReason: "Owner away" });
    expect((await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: booking.startsAt }, key())).id).not.toBe(booking.id);
    const item = (await api.listIntakeItems({})).items.find((r) => r.booking)!;
    await api.cancelBooking({ bookingId: item.booking!.id, notifyCustomer: false }, key());
    expect((await api.listIntakeItems({})).items.find((r) => r.id === item.id)?.booking).toBeNull();

    const b2 = await bookFree(), same = key();
    const first = await api.cancelBooking({ bookingId: b2.id.toUpperCase() }, same);
    expect(await api.cancelBooking({ bookingId: b2.id, reason: null, notifyCustomer: true }, same)).toEqual(first);
    expect(await api.cancelBooking({ bookingId: b2.id, reason: "Later" }, key()))
      .toMatchObject({ customerNotice: "already_cancelled", reason: null, cancelledAt: first.cancelledAt });
    expect(await fail(api.cancelBooking({ bookingId: b2.id, reason: "Other" }, same)))
      .toMatchObject({ details: { reason: "idempotency_key_reused" } });

    const contact = (await api.listContacts({})).items.find((i) => i.email)!;
    const { slots } = await api.getSlots({ resourceId: SHOWROOM_ID, ...DEMO_WEEK });
    const one = await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[1]!.startsAt }, key());
    const two = await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[3]!.startsAt }, key());
    const three = await api.createBooking({ resourceId: SHOWROOM_ID, startsAt: slots[5]!.startsAt }, key());
    for (const b of [one, two]) await api.linkBookingContact({ bookingId: b.id, contactId: contact.id, expectedRevision: 0 }, key());
    const { contact: ph } = await api.createOrFindContact(
      { displayName: "Placeholder", email: "nobody@placeholder.invalid", phone: null }, key());
    await api.linkBookingContact({ bookingId: three.id, contactId: ph.id, expectedRevision: 0 }, key());
    expect([(await api.cancelBooking({ bookingId: one.id }, key())).customerNotice,
      (await api.cancelBooking({ bookingId: two.id, notifyCustomer: false }, key())).customerNotice,
      (await api.cancelBooking({ bookingId: three.id }, key())).customerNotice]).toEqual(["queued", "off", "no_email"]);
  });

  it("rejects ended bookings, overlong reasons, and unknown booking IDs", async () => {
    const { api, key, bookFree } = demoKit(), booking = await bookFree();
    const cutoff = new Date(Math.max(Date.parse(booking.endsAt), DEMO_NOW.getTime()) + 60_000).toISOString();
    const later = demoKit(new Date(cutoff)), old = (await later.api.listBookings({})).items.find((i) => i.endsAt < cutoff)!;
    expect(await fail(later.api.cancelBooking({ bookingId: old.id }, key())))
      .toMatchObject({ kind: "conflict", details: { reason: "booking_over" } });
    expect(await fail(api.cancelBooking({ bookingId: booking.id, reason: "x".repeat(501) }, key()))).toMatchObject({ kind: "validation" });
    expect(await fail(api.cancelBooking({ bookingId: MISSING_ID }, key()))).toMatchObject({ kind: "not_found" });
    expect((await api.getBooking(booking.id)).status).toBe("confirmed");
  });
});
