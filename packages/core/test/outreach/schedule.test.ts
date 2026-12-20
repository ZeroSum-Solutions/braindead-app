import { describe, expect, it } from "vitest";
import { holidayDates } from "../../src/outreach/holidays.js";
import {
  addBusinessDays, clockMinutes, DEFAULT_WARMUP, inWindow, isBusinessDay, isDue, isHoliday, isSendDay,
  localMoment, mayStartSend, nextLocalMidnight, nextSendDay, warmupCap,
} from "../../src/outreach/schedule.js";

const LA = "America/Los_Angeles", at = (iso: string) => Date.parse(iso);
const may = (iso: string, timeZone = LA, start = 480, end = 630) =>
  mayStartSend({ timeZone, nowMs: at(iso), windowStartMin: start, windowEndMin: end });

describe("business days, holidays, DST, windows and warm-up (OS-11, OS-12)", () => {
  it("checks business days, holidays, send days, DST local moments/midnight, and window bounds", () => {
    for (const [d, n, out] of [
      ["2026-11-06", 1, "2026-11-09"], ["2026-11-04", 3, "2026-11-09"], ["2026-11-09", 0, "2026-11-09"],
      ["2026-11-09", 5, "2026-11-16"], ["2026-11-07", 1, "2026-11-09"], ["2026-11-13", 8, "2026-11-25"],
    ] as const) expect(addBusinessDays(d, n)).toBe(out);
    expect([isBusinessDay("2026-11-07"), isBusinessDay("2026-11-08"), isBusinessDay("2026-11-09"),
      isDue("2026-11-09", "2026-11-09"), isDue("2026-11-10", "2026-11-09"), isDue("2026-11-06", "2026-11-09"),
      inWindow(630, clockMinutes("08:00"), clockMinutes("10:30")),
      nextLocalMidnight(LA, at("2026-11-09T18:00:00Z")), nextLocalMidnight(LA, at("2026-11-01T12:00:00Z"))])
      .toEqual([false, false, true, true, false, true, false, at("2026-11-10T08:00:00Z"), at("2026-11-02T08:00:00Z")]);
    expect(() => addBusinessDays("2026-11-09", -1)).toThrow(RangeError);
    expect(() => isBusinessDay("2026-02-30")).toThrow(RangeError);
    for (const [iso, date, minutes] of [
      ["2026-10-31T16:00:00Z", "2026-10-31", 540], ["2026-11-02T17:00:00Z", "2026-11-02", 540],
      ["2026-11-02T07:59:00Z", "2026-11-01", 1439], ["2027-03-15T16:00:00Z", "2027-03-15", 540],
      ["2027-03-15T15:00:00Z", "2027-03-15", 480],
    ] as const) expect(localMoment(LA, at(iso))).toMatchObject({ date, minutes });

    for (const [y, dates] of [
      [2026, ["2026-01-01", "2026-01-19", "2026-02-16", "2026-05-25", "2026-06-19", "2026-07-03",
        "2026-09-07", "2026-10-12", "2026-11-11", "2026-11-26", "2026-11-27", "2026-12-25"]],
      [2027, ["2027-01-01", "2027-01-18", "2027-02-15", "2027-05-31", "2027-06-18", "2027-07-05",
        "2027-09-06", "2027-10-11", "2027-11-11", "2027-11-25", "2027-11-26", "2027-12-24", "2027-12-31"]],
      [2028, ["2028-01-17", "2028-02-21", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04",
        "2028-10-09", "2028-11-10", "2028-11-23", "2028-11-24", "2028-12-25"]],
    ] as const) expect(holidayDates(y)).toEqual(dates);
    for (const [d, hol, send, next] of [
      ["2027-12-31", true, false, "2028-01-03"], ["2028-01-03", false, true, "2028-01-03"],
      ["2028-11-11", false, false, "2028-11-13"], ["2026-11-25", false, true, "2026-11-25"],
      ["2026-11-26", true, false, "2026-11-30"], ["2026-11-27", true, false, "2026-11-30"],
      ["2026-11-28", false, false, "2026-11-30"], ["2026-11-30", false, true, "2026-11-30"],
      ["2026-12-25", true, false, "2026-12-28"], ["2026-07-03", true, false, "2026-07-06"],
    ] as const) expect([isHoliday(d), isSendDay(d), nextSendDay(d)], d).toEqual([hol, send, next]);
  });

  it.each<[string, boolean, string?, number?, number?]>([
    ["2026-11-09T15:59:00Z", false], ["2026-11-09T16:00:00Z", true], ["2026-11-09T18:29:00Z", true], ["2026-11-09T18:30:00Z", false],
    ["2026-10-30T15:00:00Z", true], ["2026-10-30T16:00:00Z", true], ["2026-11-02T16:00:00Z", true], ["2026-11-02T15:00:00Z", false],
    ["2026-11-07T17:00:00Z", false], ["2026-11-08T17:00:00Z", false], ["2026-11-06T17:00:00Z", true], ["2026-11-07T07:30:00Z", false],
    ["2026-11-25T17:00:00Z", true], ["2026-11-26T17:00:00Z", false], ["2026-11-27T17:00:00Z", false], ["2026-11-30T17:00:00Z", true],
    ["2026-12-24T17:00:00Z", true], ["2026-12-25T17:00:00Z", false], ["2026-12-28T17:00:00Z", true],
    ["2026-11-27T03:00:00Z", false, LA, 0, 1440], ["2026-11-26T05:00:00Z", true, LA, 0, 1440],
    ["2026-11-25T20:30:00Z", false, "Pacific/Auckland", 0, 1440], ["2026-11-28T07:00:00Z", false, LA, 0, 1440],
    ["2026-11-30T00:00:00Z", true, "Asia/Tokyo", 0, 1440], ["2026-11-30T00:00:00Z", false, LA, 0, 1440],
  ])("mayStartSend(%s) -> %s", (iso, expected, tz = LA, s = clockMinutes("08:00"), e = clockMinutes("10:30")) => {
    expect(may(iso, tz, s, e)).toBe(expected);
  });

  it("computes warm-up ramp and rejects invalid inputs", () => {
    const first = "2026-11-02", on = (d: number) => new Date(Date.UTC(2026, 10, 2 + d)).toISOString().slice(0, 10);
    expect(DEFAULT_WARMUP).toEqual({ start: 5, step: 5, periodDays: 7 });
    for (const [today, cap, ramp, expected] of [
      [first, 20, undefined, 5], [on(6), 20, undefined, 5], [on(7), 20, undefined, 10], [on(13), 20, undefined, 10],
      [on(14), 20, undefined, 15], [on(21), 20, undefined, 20], [on(400), 20, undefined, 20], [on(400), 12, undefined, 12],
      [first, 3, undefined, 3], [on(30), 1, undefined, 1],
      [first, 20, { start: 50, step: 0, periodDays: 7 }, 20], [on(2), 20, { start: 2, step: 3, periodDays: 2 }, 5],
    ] as const) expect(warmupCap(first, today, cap, ramp)).toBe(expected);
    for (const [a, b, cap, ramp] of [
      [first, "2026-11-01", 20], [first, first, 0], ["2026-13-01", first, 20], [first, first, 20, { start: 0, step: 5, periodDays: 7 }],
    ] as Array<[string, string, number, { start: number; step: number; periodDays: number }?]>)
      expect(() => warmupCap(a, b, cap, ramp)).toThrow(RangeError);
  });
});
