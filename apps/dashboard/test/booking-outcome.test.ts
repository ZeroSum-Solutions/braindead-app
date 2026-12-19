// booking.md B-37..B-43: booking outcome eligibility, labels, toasts, and errors.
import { describe, expect, it } from "vitest";
import { bookingOutcomeMessage, canMarkOutcome, outcomeLabel, outcomeToast } from "../src/components/calendar/booking-outcome";
import { ApiError, demoError, type BookingView } from "../src/lib/api";

const NOW = Date.parse("2026-10-18T13:00:00.000Z");
const view = (patch: Partial<BookingView> = {}) => ({
  id: "b8c2d4e6-1a3f-4b5c-9d7e-000000000010", resourceId: "r", startsAt: "2026-10-15T14:00:00.000Z",
  endsAt: "2026-10-15T14:30:00.000Z", status: "confirmed", outcome: null, ...patch,
}) as BookingView;

describe("booking outcome helpers", () => {
  it.each([
    [{}, true], [{ outcome: "no_show" }, true], [{ startsAt: new Date(NOW).toISOString() }, true],
    [{ startsAt: "2026-10-19T14:00:00.000Z" }, false], [{ status: "cancelled" }, false],
  ] as const)("canMarkOutcome %j -> %s (B-39)", (patch, ok) => expect(canMarkOutcome(view(patch), NOW)).toBe(ok));

  it("formats labels, toasts, and error messages", () => {
    const at = "Thu, Oct 15 at 10:00 AM";
    expect([outcomeLabel("completed"), outcomeLabel("no_show")]).toEqual(["Completed", "No-show"]);
    expect([
      outcomeToast(at, "completed", true), outcomeToast(at, "no_show", true),
      outcomeToast(at, "completed", false), outcomeToast(at, "no_show", false),
    ]).toEqual([
      `Marked ${at} completed. A review request can follow.`,
      `Marked ${at} as a no-show. A review request that has not gone out yet will not be sent.`,
      `${at} was already marked completed.`, `${at} was already marked no-show.`,
    ]);
    expect(bookingOutcomeMessage(demoError("Conflict", { reason: "booking_not_started" }))).toMatch(/not started/);
    expect(bookingOutcomeMessage(demoError("Conflict", { reason: "booking_cancelled" }))).toMatch(/cancelled/);
    expect(bookingOutcomeMessage(demoError("NotFound"))).toMatch(/no longer on file/);
    expect(bookingOutcomeMessage(new ApiError("network", "offline"))).toBeUndefined();
  });
});
