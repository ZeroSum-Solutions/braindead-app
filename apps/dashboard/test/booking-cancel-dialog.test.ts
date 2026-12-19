// booking.md B-30, B-33: cancel toast and error copy.
import { describe, expect, it } from "vitest";
import { cancelBookingMessage, cancelledToast } from "../src/components/calendar/booking-cancel-dialog";
import { ApiError, demoError } from "../src/lib/api";

const at = "Mon, Oct 26 at 10:00 AM";

describe("booking cancel dialog copy", () => {
  it.each([
    ["Ana Ruiz", "queued", `Cancelled ${at}. An email to Ana Ruiz is queued.`],
    ["Ana Ruiz", "off", `Cancelled ${at}. No email was sent.`],
    [null, "no_email", `Cancelled ${at}. The customer has no email on file, so nothing was sent.`],
    [null, "no_customer", `Cancelled ${at}.`],
    [null, "already_cancelled", `${at} was already cancelled.`],
  ] as const)("cancelledToast(%s, %s)", (name, notice, expected) => expect(cancelledToast(at, name, notice)).toBe(expected));

  it("maps ended and missing booking errors only", () => {
    expect(cancelBookingMessage(demoError("Conflict", { reason: "booking_over" }))).toMatch(/already over/);
    expect(cancelBookingMessage(demoError("NotFound"))).toMatch(/no longer on file/);
    expect(cancelBookingMessage(new ApiError("network", "offline"))).toBeUndefined();
  });
});
