// G-7 busy rules: pure function, no database.
import { describe, expect, it } from "vitest";
import { busySpan, localMidnight, type GoogleEvent } from "../../src/index.js";
import { daysFromCivil } from "../../src/booking/time-zone.js";

const ms = (iso: string) => Date.parse(iso), NY = "America/New_York";
const OWN = { tenantId: "8f9c2b1e-3d4a-4b5c-9e6f-7a8b9c0d1e2f", resourceId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" };
const timed = (x: Partial<GoogleEvent> = {}): GoogleEvent => ({
  id: "evt1", start: { dateTime: "2026-10-21T10:00:00-04:00" }, end: { dateTime: "2026-10-21T11:30:00-04:00" }, ...x,
});
const day = (s: string, e: string, x: Partial<GoogleEvent> = {}): GoogleEvent =>
  ({ id: "evt2", start: { date: s }, end: { date: e }, ...x });
const span = (ev: GoogleEvent, tz = NY) => busySpan(ev, tz, OWN);
const pushed = (p: Record<string, string>) => timed({ extendedProperties: { private: p } });
const { start: _s, ...noStart } = timed(), { end: _e, ...noEnd } = timed();

describe("busySpan (G-7)", () => {
  it.each([
    ["offset timed", timed(), NY, "2026-10-21T14:00:00Z", "2026-10-21T15:30:00Z"],
    ["fractional UTC", timed({ start: { dateTime: "2026-10-21T14:00:00Z" }, end: { dateTime: "2026-10-21T14:45:00.500Z" } }),
      "UTC", "2026-10-21T14:00:00Z", "2026-10-21T14:45:00.500Z"],
    ["all-day fall back (49h)", day("2026-10-31", "2026-11-02"), NY, "2026-10-31T04:00:00Z", "2026-11-02T05:00:00Z"],
    ["all-day spring forward (23h)", day("2026-03-08", "2026-03-09"), NY, "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
    ["all-day UTC", day("2026-10-21", "2026-10-22"), "UTC", "2026-10-21T00:00:00Z", "2026-10-22T00:00:00Z"],
  ])("blocks %s", (_n, ev, tz, s, e) => { expect(span(ev, tz)).toEqual({ start: ms(s), end: ms(e) }); });

  it.each([
    ["confirmed opaque OOO", timed({ status: "confirmed", transparency: "opaque", eventType: "outOfOffice",
      attendees: [{ self: true, responseStatus: "accepted" }, { responseStatus: "declined" }] })],
    ["tentative default", timed({ status: "tentative", eventType: "default" })],
    ["other attendee declined",
      timed({ attendees: [{ self: false, responseStatus: "declined" }, { self: true, responseStatus: "needsAction" }] })],
    ["pushed other resource", pushed({ zs_booking: "b", zs_tenant: OWN.tenantId, zs_resource: "other-resource" })],
    ["pushed other tenant", pushed({ zs_booking: "b", zs_tenant: "other-tenant", zs_resource: OWN.resourceId })],
    ["pushed no zs_resource", pushed({ zs_booking: "b", zs_tenant: OWN.tenantId })],
    ["pushed no zs_booking", pushed({ zs_tenant: OWN.tenantId, zs_resource: OWN.resourceId })],
    ["unrelated private prop", pushed({ other: "x" })],
  ])("busy: %s", (_n, ev) => { expect(span(ev)).not.toBeNull(); });

  it.each([
    ["cancelled", timed({ status: "cancelled" })], ["transparent", timed({ transparency: "transparent" })],
    ["workingLocation", timed({ eventType: "workingLocation" })], ["birthday", day("2026-10-21", "2026-10-22", { eventType: "birthday" })],
    ["self declined", timed({ attendees: [{ self: true, responseStatus: "declined" }] })],
    ["own pushed", pushed({ zs_booking: "b", zs_tenant: OWN.tenantId, zs_resource: OWN.resourceId })],
    ["no start", noStart], ["no end", noEnd], ["no offset", timed({ start: { dateTime: "2026-10-21T10:00:00" } })],
    ["bad text", timed({ start: { dateTime: "tomorrow" } })], ["bad month", timed({ start: { dateTime: "2026-13-21T10:00:00Z" } })],
    ["bad hour", timed({ start: { dateTime: "2026-10-21T25:00:00Z" } })], ["mixed date/dateTime", timed({ start: { date: "2026-10-21" } })],
    ["empty times", timed({ start: {}, end: {} })], ["impossible date", day("2026-02-30", "2026-03-01")],
    ["date with time", day("2026-10-21T00:00", "2026-10-22")], ["slash date", day("10/21/2026", "2026-10-22")],
    ["zero timed", timed({ end: { dateTime: "2026-10-21T10:00:00-04:00" } })],
    ["reversed timed", timed({ end: { dateTime: "2026-10-21T09:00:00-04:00" } })],
    ["zero all-day", day("2026-10-21", "2026-10-21")], ["reversed all-day", day("2026-10-22", "2026-10-21")],
  ])("free: %s", (_n, ev) => { expect(span(ev)).toBeNull(); });

  it("starts a day whose midnight is skipped at the transition", () => {
    expect([localMidnight("America/Santiago", daysFromCivil(2026, 9, 6)),
      localMidnight("America/Santiago", daysFromCivil(2026, 9, 5))]).toEqual([ms("2026-09-06T04:00:00Z"), ms("2026-09-05T04:00:00Z")]);
  });
});
