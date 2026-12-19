import { describe, expect, it } from "vitest";
import {
  addBusinessDays, clockMinutes, DEFAULT_WARMUP, inWindow, isBusinessDay, isDue, localMoment, mayStartSend, nextLocalMidnight, warmupCap,
} from "../../src/outreach/schedule.js";

const LA = "America/Los_Angeles";
const at = (iso: string) => Date.parse(iso);
const may = (iso: string, start = 480, end = 630) =>
  mayStartSend({ timeZone: LA, nowMs: at(iso), windowStartMin: start, windowEndMin: end });

describe("business days, DST and windows (OS-11)", () => {
  it.each<[string, number, string]>([
    ["2026-11-06", 1, "2026-11-09"], ["2026-11-04", 3, "2026-11-09"], ["2026-11-09", 0, "2026-11-09"],
    ["2026-11-09", 5, "2026-11-16"], ["2026-11-07", 1, "2026-11-09"], ["2026-11-13", 8, "2026-11-25"],
  ])("addBusinessDays(%s, %i) -> %s", (d, n, out) => { expect(addBusinessDays(d, n)).toBe(out); });

  it("checks business days, rejects bad inputs, due dates, and DST local moments/midnight", () => {
    expect([isBusinessDay("2026-11-07"), isBusinessDay("2026-11-08"), isBusinessDay("2026-11-09")]).toEqual([false, false, true]);
    expect(() => addBusinessDays("2026-11-09", -1)).toThrow(RangeError);
    expect(() => isBusinessDay("2026-02-30")).toThrow(RangeError);
    for (const [iso, date, minutes] of [
      ["2026-10-31T16:00:00Z", "2026-10-31", 540], ["2026-11-02T17:00:00Z", "2026-11-02", 540],
      ["2026-11-02T07:59:00Z", "2026-11-01", 1439], ["2027-03-15T16:00:00Z", "2027-03-15", 540],
      ["2027-03-15T15:00:00Z", "2027-03-15", 480],
    ] as const) expect(localMoment(LA, at(iso))).toMatchObject({ date, minutes });
    expect([isDue("2026-11-09", "2026-11-09"), isDue("2026-11-10", "2026-11-09"), isDue("2026-11-06", "2026-11-09")])
      .toEqual([true, false, true]);
    expect(nextLocalMidnight(LA, at("2026-11-09T18:00:00Z"))).toBe(at("2026-11-10T08:00:00Z"));
    expect(nextLocalMidnight(LA, at("2026-11-01T12:00:00Z"))).toBe(at("2026-11-02T08:00:00Z"));
  });

  it.each<[string, boolean]>([
    ["2026-11-09T15:59:00Z", false], ["2026-11-09T16:00:00Z", true], ["2026-11-09T18:29:00Z", true], ["2026-11-09T18:30:00Z", false],
    ["2026-10-30T15:00:00Z", true], ["2026-10-30T16:00:00Z", true], ["2026-11-02T16:00:00Z", true], ["2026-11-02T15:00:00Z", false],
    ["2026-11-07T17:00:00Z", false], ["2026-11-08T17:00:00Z", false], ["2026-11-06T17:00:00Z", true], ["2026-11-07T07:30:00Z", false],
  ])("mayStartSend(%s) -> %s", (iso, expected) => {
    expect(may(iso, clockMinutes("08:00"), clockMinutes("10:30"))).toBe(expected);
  });

  it("treats window end as exclusive", () => { expect(inWindow(630, clockMinutes("08:00"), clockMinutes("10:30"))).toBe(false); });
});

describe("warm-up ramp (OS-12)", () => {
  const first = "2026-11-02";
  const on = (days: number) => new Date(Date.UTC(2026, 10, 2 + days)).toISOString().slice(0, 10);

  it.each<[string, number, { start: number; step: number; periodDays: number } | undefined, number]>([
    [first, 20, undefined, 5], [on(6), 20, undefined, 5], [on(7), 20, undefined, 10], [on(13), 20, undefined, 10],
    [on(14), 20, undefined, 15], [on(21), 20, undefined, 20], [on(400), 20, undefined, 20], [on(400), 12, undefined, 12],
    [first, 3, undefined, 3], [on(30), 1, undefined, 1],
    [first, 20, { start: 50, step: 0, periodDays: 7 }, 20], [on(2), 20, { start: 2, step: 3, periodDays: 2 }, 5],
  ])("warmupCap(%s, cap=%i) -> %i", (today, cap, ramp, expected) => {
    expect(DEFAULT_WARMUP).toEqual({ start: 5, step: 5, periodDays: 7 });
    expect(warmupCap(first, today, cap, ramp)).toBe(expected);
  });

  it.each<[string, string, number, { start: number; step: number; periodDays: number }?]>([
    [first, "2026-11-01", 20], [first, first, 0], ["2026-13-01", first, 20], [first, first, 20, { start: 0, step: 5, periodDays: 7 }],
  ])("rejects invalid warmupCap(%s, %s, %i)", (a, b, cap, ramp) => { expect(() => warmupCap(a, b, cap, ramp)).toThrow(RangeError); });
});
