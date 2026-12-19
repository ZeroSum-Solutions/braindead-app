import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { bad, badAll, chk, cmd, ID as T, ID2 as B, ID3 as K, ID4, ok, paths } from "./helpers.js";

describe("booking contracts (BC-3, BC-4, BC-6, BC-9, B-3, B-17, B-47, P-12, P-24)", () => {
  it("validates booking customer link/unlink, result, reads, and contactId filter", () => {
    const link = (payload: unknown, id = B) => cmd("booking.contact.link", "booking", payload, id);
    const unlink = (type = "booking", action = "booking.contact.unlink") => cmd(action, type, { bookingId: B, expectedRevision: 1 }, B);
    const summary = {
      id: B, tenantId: T, resourceId: K, startsAt: "2026-11-02T10:00:00.000Z", endsAt: "2026-11-02T10:30:00.000Z",
      occupiedStartsAt: "2026-11-02T10:00:00.000Z", occupiedEndsAt: "2026-11-02T10:30:00.000Z", bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0, status: "confirmed", createdAt: "2026-10-23T09:00:00.000Z", source: "owner", intakeItemId: null,
      customer: { contactId: K, name: "Ana Ruiz", status: "linked" }, outcome: null,
    };
    chk(C.linkBookingContactCommandSchema, [link({ bookingId: B, contactId: K, expectedRevision: 0 })],
      [link({ bookingId: B, contactId: K, expectedRevision: 4 }, K)]);
    badAll(C.linkBookingContactRequestSchema, [
      ...[-1, 1.5, 2_147_483_648, "0", null].map((expectedRevision) => ({ contactId: K, expectedRevision })),
      { contactId: K, expectedRevision: 0, bookingId: B }, { expectedRevision: 0 }, { contactId: "nope", expectedRevision: 0 },
    ]);
    bad(C.createBookingCommandSchema, cmd("booking.create", "booking",
      { bookingId: B, resourceId: K, startsAt: "2026-11-02T10:00:00.000Z", contactId: K }, B));
    chk(C.unlinkBookingContactCommandSchema, [unlink()], [unlink("booking", "booking.contact.link"), unlink("deal")]);
    chk(C.unlinkBookingContactRequestSchema, [{ expectedRevision: 0 }], [{ expectedRevision: -1 }, { expectedRevision: 2, contactId: K }]);
    expect([C.bookingContactResultSchema.parse({ bookingId: B, customer: summary.customer, revision: 1 }).revision,
      C.bookingContactResultSchema.parse({ bookingId: B, customer: null, revision: 2 }).customer]).toEqual([1, null]);
    badAll(C.bookingContactResultSchema, [
      { bookingId: B, customer: { contactId: K, name: "Ana", status: "new_contact" }, revision: 1 },
      { bookingId: B, customer: null, revision: 0 },
    ]);
    bad(C.bookingContactOutputSchema, { result: { bookingId: B, customer: null, revision: 2 } });
    chk(C.bookingSummarySchema, [summary], [{ ...summary, customerRevision: 1 }, { ...summary, outcome: "unknown" }]);
    const { outcome: _, ...noOut } = summary;
    chk(C.bookingDetailSchema, [
      { ...summary, customerRevision: 1 }, { ...summary, customerRevision: 0, customer: null },
      { ...noOut, customerRevision: 1 }, { ...summary, outcome: null, customerRevision: 1 },
    ], [summary, { ...summary, customerRevision: 1, extra: true }]);
    expect(C.bookingSummarySchema.parse(noOut)).not.toHaveProperty("outcome");
    expect([C.bookingSummarySchema.parse({ ...summary, outcome: null }).outcome,
      C.bookingSummarySchema.parse({ ...summary, outcome: "completed" }).outcome]).toEqual([null, "completed"]);
    expect(C.bookingDetailSchema.parse({ ...summary, customerRevision: 1, outcome: "no_show",
      outcomeAt: "2026-11-02T11:00:00.000Z" }).outcome).toBe("no_show");
    expect(C.listBookingsQuerySchema.parse({ contactId: K }).contactId).toBe(K);
    bad(C.listBookingsQuerySchema, { contactId: "nope" });
  });
  it("enforces UTC 0001..9999 booking instants and validates page edits/list", () => {
    const FIRST = "0001-01-01T00:00:00.000Z", LAST = "9999-12-31T23:59:59.999Z", Y0 = "0000-12-31T23:00:00.000Z";
    const res = { tenantId: B, id: B, timeZone: "UTC", weekly: [], overrides: [], slotLengthMinutes: 30, slotStepMinutes: 30,
      bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, bookingHorizonMinutes: 0 };
    chk(C.bookingInstantSchema, [FIRST, LAST], [Y0, "0000-01-01T00:00:00.000Z"]);
    chk(C.publicBookingRequestBodySchema.shape.startsAt, [FIRST], [Y0]);
    for (const [s, v] of [
      [C.getAvailableSlotsInputSchema, { resource: res, range: { startsAt: Y0, endsAt: FIRST }, busy: [] }],
      [C.getAvailableSlotsInputSchema, { resource: res, range: { startsAt: FIRST, endsAt: "0001-01-02T00:00:00.000Z" },
        busy: [{ kind: "external", tenantId: B, resourceId: B, startsAt: Y0, endsAt: FIRST }] }],
      [C.createBookingInputSchema, { bookingId: B, resourceId: B, startsAt: Y0 }],
      [C.createBookingRequestSchema, { resourceId: B, startsAt: Y0 }],
      [C.slotsQuerySchema, { resourceId: B, from: Y0, to: FIRST }],
      [C.listBookingsQuerySchema, { from: Y0 }], [C.listBookingsQuerySchema, { to: Y0 }],
    ] as const) bad(s, v);
    ok(C.slotsQuerySchema, { resourceId: B, from: "9999-12-31T00:00:00.000Z", to: LAST });
    ok(C.listBookingsQuerySchema, { from: FIRST, to: LAST });
    ok(C.createBookingRequestSchema, { resourceId: B, startsAt: FIRST });
    ok(C.createBookingInputSchema, { bookingId: B, resourceId: B, startsAt: LAST });
    ok(C.getAvailableSlotsInputSchema, { resource: res, range: { startsAt: FIRST, endsAt: "0001-01-02T00:00:00.000Z" }, busy: [] });
    const req = (changes: unknown) => ({ changes });
    const p = (c: unknown) => C.updateBookingPageRequestSchema.parse(req(c)).changes;
    expect([p({ title: "  Book a visit " }), p({ description: " Pick a time. " }), p({ title: "A", description: null })])
      .toEqual([{ title: "Book a visit" }, { description: "Pick a time." }, { title: "A", description: null }]);
    chk(C.updateBookingPageRequestSchema, [
      { title: "t".repeat(200) }, { title: "😀".repeat(200) }, { description: "d".repeat(2000) }, { description: "😀".repeat(2000) },
    ].map(req), [
      ...[{}, { published: true }, { title: "A", disclosureText: "x" }, { title: null }, { title: "" }, { title: "   " },
        { description: "" }, { description: "   " }, { title: "t".repeat(201) }, { description: "d".repeat(2001) }, { title: "a\u0000b" },
      ].map(req), { title: "A" }, { changes: { title: "A" }, extra: 1 },
    ]);
    expect([paths(C.updateBookingPageRequestSchema, req({ title: "" })),
      paths(C.updateBookingPageRequestSchema, req({ description: "d".repeat(2001) }))])
      .toEqual([["changes.title"], ["changes.description"]]);
    expect(C.BOOKING_PAGE_UPDATE_ACTION).toBe("booking.page.update");
    const c = cmd(C.BOOKING_PAGE_UPDATE_ACTION, "booking_page", { pageId: B, changes: { description: "Pick a time." } }, B, T);
    chk(C.updateBookingPageCommandSchema, [c], [{ ...c, target: { ...c.target, id: K } },
      { ...c, target: { ...c.target, type: "business_profile" } }, { ...c, payload: { pageId: B, changes: {} } }]);
    const ans = { actionId: ID4, result: { pageId: B, title: "Book a visit", description: null, changed: false }, replayed: true };
    expect(C.updateBookingPageResponseSchema.parse(ans)).toEqual(ans);
    bad(C.updateBookingPageResponseSchema, { ...ans, result: { ...ans.result, changed: undefined } });
    const s = { id: B, title: "Book a visit", description: null, published: true, disclosureVersion: "v1", resourceIds: [],
      publicKey: "zsb1_x", bookingUrl: "https://book.example.com/book/zsb1_x",
      embedScript: "<div></div>", embedIframe: "<iframe></iframe>" };
    expect([C.bookingPageSummarySchema.parse(s), C.bookingPageSummarySchema.parse({ ...s, description: "Pick a time." }).description])
      .toEqual([s, "Pick a time."]);
    bad(C.bookingPageSummarySchema, { ...s, description: undefined });
  });
});
