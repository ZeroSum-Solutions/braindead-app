// booking-customer.md BC-8, BC-9, booking.md B-29, B-30.
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customerChangeMessage } from "../src/components/calendar/booking-customer-dialog";
import { CalendarView } from "../src/components/calendar/calendar-view";
import { ApiError, demoError, type BookingView, type ResourceSummary } from "../src/lib/api";
import { addDays, startOfZonedDay } from "../src/lib/time";
import { has, lacks, renderClean, uuid } from "./dashboard-kit";
import { keys } from "./helpers/render";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => search.params, useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/calendar",
}));
const ZONE = "America/Chicago", studio: ResourceSummary = { id: uuid(1), name: "Studio", timeZone: ZONE, slotLengthMinutes: 60 };
const day = { resourceId: studio.id, from: startOfZonedDay("2026-10-21", ZONE).toISOString(),
  to: startOfZonedDay(addDays("2026-10-21", 1), ZONE).toISOString() };
const bk = (n: number, extra: Partial<BookingView> = {}): BookingView => ({
  id: uuid(100 + n), tenantId: uuid(2), resourceId: studio.id,
  startsAt: `2026-10-21T${15 + n}:00:00.000Z`, endsAt: `2026-10-21T${16 + n}:00:00.000Z`,
  occupiedStartsAt: `2026-10-21T${15 + n}:00:00.000Z`, occupiedEndsAt: `2026-10-21T${16 + n}:00:00.000Z`,
  bufferBeforeMinutes: 0, bufferAfterMinutes: 0, status: "confirmed", createdAt: "2026-10-20T12:00:00.000Z",
  source: "owner", intakeItemId: null, customer: null, ...extra,
});
const cal = (items: BookingView[]) => {
  search.params = new URLSearchParams({ calendar: studio.id });
  return renderClean(h(CalendarView), { fill: (c) => {
    c.setQueryData(keys.resources, [studio]); c.setQueryData(keys.bookingPages, []);
    c.setQueryData(keys.bookings(day), { items, incomplete: false, loaded: items.length });
    c.setQueryData(keys.slots({ ...day, zone: ZONE }), { resourceId: studio.id, timeZone: ZONE, zone: ZONE, slots: [] });
  } });
};

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-21T15:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); });

describe("booking customer and cancel controls", () => {
  it("renders link/change/cancel controls by source, customer, and end time, and formats errors", () => {
    const both = cal([bk(0), bk(1, { customer: { contactId: uuid(7), name: "Ana Ruiz", status: "linked" } })]);
    expect(both).toMatch(/aria-label="Link a customer for \d{1,2}:\d{2} [AP]M"/);
    expect(both).toMatch(/aria-label="Change customer for \d{1,2}:\d{2} [AP]M"/);
    const unlinked = cal([bk(0)]);
    has(unlinked, "No customer linked", "Link a customer", "Cancel booking"); lacks(unlinked, "Change customer");
    expect(unlinked).toMatch(/aria-label="Cancel booking at \d{1,2}:\d{2} [AP]M"/);
    const linked = cal([bk(0, { customer: { contactId: uuid(7), name: "Ana Ruiz", status: "linked" } })]);
    has(linked, "Ana Ruiz", "Change customer"); expect(linked).not.toMatch(/Link a customer|No customer linked/);
    const web = cal([bk(0, { source: "website", intakeItemId: uuid(9),
      customer: { contactId: uuid(7), name: "Linnea Castellanos", status: "linked" } })]);
    has(web, "Linnea Castellanos", "Cancel booking"); expect(web).not.toMatch(/Link a customer|Change customer/);
    lacks(cal([bk(0, { startsAt: "2026-10-21T09:00:00.000Z", endsAt: "2026-10-21T10:00:00.000Z" })]), "Cancel booking");

    const stale = customerChangeMessage(demoError("Conflict", { reason: "stale_revision", currentRevision: 3 }));
    expect(stale).toMatch(/customer changed/i); expect(stale).not.toMatch(/deal/i);
    expect(customerChangeMessage(demoError("Conflict", { reason: "intake_booking" }))).toMatch(/website/i);
    expect(customerChangeMessage(demoError("NotFound"))).toMatch(/no longer on file/i);
    expect(customerChangeMessage(new ApiError("server", "x", 500))).toBeUndefined();
  });
});
