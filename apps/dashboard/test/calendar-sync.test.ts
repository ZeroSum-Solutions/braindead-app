// google-calendar.md G-2, G-4, G-9: calendar connection selection and status copy.
import { describe, expect, it } from "vitest";
import type { CalendarConnection } from "@zs/contracts";
import { ApiError } from "../src/lib/api/errors";
import {
  busyTimesChanged, CANCELLED_MESSAGE, CONFIRM_EXPIRED_MESSAGE, confirmErrorNotice, connectErrorMessage, CONNECTED_MESSAGE,
  currentConnection, disconnectingStatus, GOOGLE_ACCESS_URL, GRANT_CHANGED_MESSAGE, RETURN_REASONS, returnNotice,
} from "../src/lib/calendar-sync";

const RESOURCE = "3c1e5a7b-9d2f-4e6a-8b1c-000000000001", OTHER = "3c1e5a7b-9d2f-4e6a-8b1c-000000000002";
let seq = 0;
const row = (status: CalendarConnection["status"], createdAt: string, resourceId = RESOURCE): CalendarConnection => ({
  id: `b7d9f1a3-5c7e-4a9b-8d1f-${String(++seq).padStart(12, "0")}`, provider: "google", resourceId,
  calendarId: "primary", accountEmail: "owner@haldenrowe.example", status, lastSyncedAt: null, lastError: null, createdAt,
});

describe("calendar sync helpers", () => {
  it("selects currentConnection, maps notices/errors, detects busyTimesChanged, and words disconnectingStatus (G-9)", () => {
    const live = row("reauthorize", "2026-10-01T00:00:00.000Z"), newer = row("disconnecting", "2026-10-02T00:00:00.000Z");
    expect([currentConnection([newer, live, row("disconnected", "2026-10-03T00:00:00.000Z")], RESOURCE),
      currentConnection([row("disconnecting", "2026-10-01T00:00:00.000Z"), newer], RESOURCE),
      currentConnection([row("disconnected", "2026-10-03T00:00:00.000Z")], RESOURCE),
      currentConnection([row("active", "2026-10-03T00:00:00.000Z", OTHER)], RESOURCE)]).toEqual([live, newer, null, null]);

    expect([returnNotice("connected", null), returnNotice("error", "browser_mismatch"), returnNotice("error", "denied")?.message,
      returnNotice(null, null), returnNotice("maybe", null), returnNotice("confirm", null), returnNotice("confirm", "denied")]).toEqual([
      { tone: "success", message: CONNECTED_MESSAGE },
      { tone: "error", message: "Finish connecting in the same browser you started in. Try again from this page." },
      "Google access was not allowed. Nothing changed.", null, null, null, null]);
    for (const r of ["denied", "exchange_failed", "no_refresh_token", "scope_missing", "forbidden", "conflict",
      "browser_mismatch", "invalid_state", "unavailable"]) expect(RETURN_REASONS[r], r).toMatch(/^[A-Z].*\.$/);
    for (const r of ["something_new", "toString"]) {
      expect(returnNotice("error", r)).toMatchObject({ tone: "error", message: expect.stringMatching(/could not be connected/) });
    }
    expect([CONFIRM_EXPIRED_MESSAGE, CANCELLED_MESSAGE])
      .toEqual(["That connection request expired. Connect again.", "Nothing was connected."]);
    expect([confirmErrorNotice(new ApiError("not_found", "x", 404)),
      confirmErrorNotice(new ApiError("conflict", "x", 409, "Conflict", { reason: "conflict" })),
      confirmErrorNotice(new ApiError("forbidden", "x", 403)),
      confirmErrorNotice(new ApiError("conflict", "x", 409, "Conflict", { reason: "grant_changed" })),
      confirmErrorNotice(new ApiError("validation", "Some details need another look.", 400))]).toEqual([
      { tone: "error", message: CONFIRM_EXPIRED_MESSAGE }, { tone: "error", message: RETURN_REASONS.conflict },
      { tone: "error", message: RETURN_REASONS.forbidden }, { tone: "error", message: GRANT_CHANGED_MESSAGE },
      { tone: "error", message: "Some details need another look." }]);
    for (const err of [new ApiError("network", "You look offline."), new ApiError("server", "x", 503),
      new ApiError("invalid_response", "x", 200), new Error("boom")]) expect(confirmErrorNotice(err)).toBeNull();
    expect([connectErrorMessage(new ApiError("not_found", "x", 404)), connectErrorMessage(new ApiError("forbidden", "x", 403)),
      connectErrorMessage(new ApiError("network", "You look offline."))])
      .toEqual(["Google Calendar is not set up on this server yet.", "Only an owner can connect calendars.", "You look offline."]);

    const active = row("active", "2026-10-01T00:00:00.000Z"), synced = { ...active, lastSyncedAt: "2026-10-20T12:00:00.000Z" };
    expect([busyTimesChanged([active], [synced]), busyTimesChanged([synced], [{ ...synced, status: "disconnecting" }]),
      busyTimesChanged([{ ...synced, status: "disconnecting" }], [{ ...synced, status: "disconnected" }]),
      busyTimesChanged([synced], []), busyTimesChanged([], [synced]), busyTimesChanged([active], [active, { ...synced, id: OTHER }]),
      busyTimesChanged([synced], [{ ...synced }]),
      busyTimesChanged([synced], [row("active", "2026-10-02T00:00:00.000Z", OTHER), synced]),
      busyTimesChanged([], [row("active", "2026-10-02T00:00:00.000Z", OTHER)])])
      .toEqual([true, true, true, true, true, true, false, false, false]);
    expect(disconnectingStatus(null))
      .toEqual({ message: "Removing its busy times. Events already added stay in Google.", stuck: false });
    for (const c of ["google_403", "google_network", "run_deadline", "token_unreadable"]) {
      const s = disconnectingStatus(c); expect(s.stuck, c).toBe(true);
      expect(s.message, c).toMatch(/^[A-Z].*still block slots.*\.$/); expect(s.message, c).not.toMatch(/Removing/);
    }
    expect(disconnectingStatus("token_unreadable").message).toMatch(/could not read the saved Google access/);
    expect(disconnectingStatus("token_unreadable").message).toMatch(/cannot confirm/);
    expect(disconnectingStatus("token_unreadable").message).not.toMatch(/has not ended/);
    expect(disconnectingStatus("google_403").message).toMatch(/Google has not confirmed the disconnect/);
    expect(new URL(GOOGLE_ACCESS_URL).origin).toBe("https://myaccount.google.com");
  });
});
