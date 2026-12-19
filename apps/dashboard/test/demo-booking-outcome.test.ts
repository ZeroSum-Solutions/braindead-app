// booking.md B-37..B-46: booking outcome rules in the demo adapter.
import { describe, expect, it } from "vitest";
import { setBookingOutcomeResultSchema } from "@zs/contracts";
import { demoKit, failure, MISSING_ID } from "./dashboard-kit";

const STARTED = "b8c2d4e6-1a3f-4b5c-9d7e-000000000010";
const UPCOMING = "b8c2d4e6-1a3f-4b5c-9d7e-000000000004";
const outcomeOf = async (api: ReturnType<typeof demoKit>["api"], id: string) =>
  (await api.listBookings({ status: "all" })).items.find((i) => i.id === id)?.outcome;

describe("demo adapter: marking a booking's outcome", () => {
  it("sets, keeps unchanged, replaces, replays idempotently, and accepts uppercase ID (B-29, B-37..B-39)", async () => {
    const { api, key } = demoKit();
    expect([await outcomeOf(api, STARTED), (await api.getBooking(STARTED)).outcome]).toEqual([undefined, undefined]);
    const done = setBookingOutcomeResultSchema.parse(
      await api.setBookingOutcome({ bookingId: STARTED, outcome: "completed" }, key()),
    );
    expect(done).toMatchObject({ booking: { id: STARTED, status: "confirmed" }, outcome: "completed", changed: true });
    expect(await outcomeOf(api, STARTED)).toBe("completed");
    expect(await api.getBooking(STARTED)).toMatchObject({ outcome: "completed", outcomeAt: done.outcomeAt });
    expect(await api.setBookingOutcome({ bookingId: STARTED.toUpperCase(), outcome: "completed" }, key()))
      .toMatchObject({ outcome: "completed", changed: false, outcomeAt: done.outcomeAt });
    const same = key();
    const swapped = await api.setBookingOutcome({ bookingId: STARTED, outcome: "no_show" }, same);
    expect(swapped).toMatchObject({ outcome: "no_show", changed: true });
    expect(await api.setBookingOutcome({ bookingId: STARTED, outcome: "no_show" }, same)).toEqual(swapped);
    expect(await failure(api.setBookingOutcome({ bookingId: STARTED, outcome: "completed" }, same)))
      .toMatchObject({ kind: "conflict", details: { reason: "idempotency_key_reused" } });
    expect(await outcomeOf(api, STARTED)).toBe("no_show");
  });

  it("enforces start clock, clears on cancel, rejects cancelled bookings, and validates input (B-39, B-41)", async () => {
    const { api, clock, key } = demoKit();
    expect(await failure(api.setBookingOutcome({ bookingId: UPCOMING, outcome: "completed" }, key())))
      .toMatchObject({ kind: "conflict", details: { reason: "booking_not_started" } });
    expect(await outcomeOf(api, UPCOMING)).toBeUndefined();
    clock.at = new Date("2026-10-19T14:45:00.000Z");
    expect(await api.setBookingOutcome({ bookingId: UPCOMING, outcome: "no_show" }, key())).toMatchObject({ outcome: "no_show" });
    await api.cancelBooking({ bookingId: UPCOMING, notifyCustomer: false }, key());
    expect([await outcomeOf(api, UPCOMING), (await api.getBooking(UPCOMING)).outcome]).toEqual([undefined, undefined]);
    expect(await api.getBooking(UPCOMING)).toMatchObject({ status: "cancelled" });
    expect(await failure(api.setBookingOutcome({ bookingId: UPCOMING, outcome: "completed" }, key())))
      .toMatchObject({ kind: "conflict", details: { reason: "booking_cancelled" } });
    expect(await failure(api.setBookingOutcome({ bookingId: STARTED, outcome: "unknown" as never }, key())))
      .toMatchObject({ kind: "validation" });
    expect(await failure(api.setBookingOutcome({ bookingId: "not-an-id", outcome: "completed" }, key())))
      .toMatchObject({ kind: "validation" });
    expect(await failure(api.setBookingOutcome({ bookingId: MISSING_ID, outcome: "completed" }, key())))
      .toMatchObject({ kind: "not_found" });
  });
});
