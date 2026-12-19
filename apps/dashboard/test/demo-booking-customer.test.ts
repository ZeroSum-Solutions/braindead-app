// booking-customer.md BC-2..BC-6: booking customer link rules in the demo adapter.
import { describe, expect, it } from "vitest";
import { bookingContactResultSchema } from "@zs/contracts";
import { SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { demoKit, fail, MISSING_ID } from "./dashboard-kit";

describe("demo adapter: the booking customer link", () => {
  it("links/unlinks with CAS, contact filter, intake_booking/404 guards, idempotency, failNext, and raceNext", async () => {
    const { api, key, bookFree } = demoKit(), booking = await bookFree();
    expect(await api.getBooking(booking.id)).toMatchObject({ customer: null, customerRevision: 0 });
    const [first, second] = (await api.listContacts({})).items;
    const expected = { contactId: first!.id, name: first!.displayName, status: "linked" };
    expect(bookingContactResultSchema.parse(await api.linkBookingContact(
      { bookingId: booking.id, contactId: first!.id, expectedRevision: 0 }, key()))).toEqual({ bookingId: booking.id, customer: expected,
      revision: 1 });
    expect(await api.getBooking(booking.id)).toMatchObject({ customerRevision: 1, customer: { contactId: first!.id } });
    expect((await api.listBookings({ resourceId: SHOWROOM_ID })).items.find((i) => i.id === booking.id)?.customer).toEqual(expected);
    expect((await api.linkBookingContact({ bookingId: booking.id, contactId: first!.id, expectedRevision: 1 }, key())).revision).toBe(1);
    expect(await fail(api.linkBookingContact({ bookingId: booking.id, contactId: second!.id, expectedRevision: 0 }, key())))
      .toMatchObject({ kind: "conflict", status: 409, details: { reason: "stale_revision", currentRevision: 1 } });
    expect(await api.unlinkBookingContact({ bookingId: booking.id, expectedRevision: 1 }, key()))
      .toEqual({ bookingId: booking.id, customer: null, revision: 2 });
    expect(await api.getBooking(booking.id)).toMatchObject({ customer: null, customerRevision: 2 });
    expect((await api.unlinkBookingContact({ bookingId: booking.id, expectedRevision: 2 }, key())).revision).toBe(2);
    expect(await fail(api.linkBookingContact({ bookingId: booking.id, contactId: second!.id, expectedRevision: 1 }, key())))
      .toMatchObject({ details: { reason: "stale_revision", currentRevision: 2 } });
    expect((await api.linkBookingContact({ bookingId: booking.id, contactId: second!.id, expectedRevision: 2 }, key())).revision).toBe(3);

    const labelled = (await api.listBookings({})).items.find((i) => i.source === "owner" && i.contactName)!;
    await api.linkBookingContact({ bookingId: labelled.id, contactId: first!.id, expectedRevision: 0 }, key());
    expect((await api.listBookings({ contactId: first!.id })).items.find((i) => i.id === labelled.id)?.contactName).toBeNull();
    await api.unlinkBookingContact({ bookingId: labelled.id, expectedRevision: 1 }, key());
    expect((await api.listBookings({ contactId: first!.id })).items.map((i) => i.id)).not.toContain(labelled.id);
    expect((await api.listBookings({})).items.find((i) => i.id === labelled.id)?.contactName).toBeNull();

    const website = (await api.listBookings({})).items.find((i) => i.source === "website")!;
    expect(await fail(api.linkBookingContact({ bookingId: website.id, contactId: first!.id, expectedRevision: 0 }, key())))
      .toMatchObject({ kind: "conflict", details: { reason: "intake_booking" } });
    for (const [bid, cid] of [[MISSING_ID, first!.id], [booking.id, MISSING_ID]] as const) {
      expect(await fail(api.linkBookingContact({ bookingId: bid, contactId: cid, expectedRevision: 0 }, key())))
        .toMatchObject({ kind: "not_found" });
    }
    expect(await fail(api.getBooking(MISSING_ID))).toMatchObject({ kind: "not_found" });

    const b2 = await bookFree(), opts = key(), i2 = { bookingId: b2.id, contactId: first!.id, expectedRevision: 0 };
    api.failNextBookingLink(); expect(await fail(api.linkBookingContact(i2, opts))).toMatchObject({ kind: "network" });
    expect(await api.getBooking(b2.id)).toMatchObject({ customer: null, customerRevision: 0 });
    const one = await api.linkBookingContact(i2, opts); expect(await api.linkBookingContact(i2, opts)).toEqual(one);
    expect(api.writeLog().filter((w) => w.operation === "booking.contact.link" && w.idempotencyKey === opts.idempotencyKey)
      .map((w) => w.outcome)).toEqual(["applied", "replayed"]);
    expect(await fail(api.linkBookingContact({ ...i2, contactId: second!.id }, opts)))
      .toMatchObject({ details: { reason: "idempotency_key_reused" } });
    const b3 = await bookFree(), i3 = { bookingId: b3.id, contactId: first!.id, expectedRevision: 0 };
    api.raceNextBookingLink();
    expect(await fail(api.linkBookingContact(i3, key()))).toMatchObject({ details: { reason: "stale_revision", currentRevision: 1 } });
    const now = await api.getBooking(b3.id);
    expect([now.customerRevision, now.customer?.contactId !== first!.id]).toEqual([1, true]);
    expect((await api.linkBookingContact({ ...i3, expectedRevision: now.customerRevision }, key())).revision).toBe(2);
  });
});
