import { describe, expect, it } from "vitest";
import { holidayDates } from "../../src/outreach/holidays.js";
import { isHoliday, isSendDay, mayStartSend, nextSendDay } from "../../src/outreach/schedule.js";

const LA = "America/Los_Angeles";
const may = (iso: string, timeZone = LA, win = { windowStartMin: 0, windowEndMin: 1440 }) =>
  mayStartSend({ timeZone, nowMs: Date.parse(iso), ...win });

describe("the outreach holiday calendar (OS-11)", () => {
  it.each<[number, string[]]>([
    [2026, ["2026-01-01", "2026-01-19", "2026-02-16", "2026-05-25", "2026-06-19", "2026-07-03",
      "2026-09-07", "2026-10-12", "2026-11-11", "2026-11-26", "2026-11-27", "2026-12-25"]],
    [2027, ["2027-01-01", "2027-01-18", "2027-02-15", "2027-05-31", "2027-06-18", "2027-07-05",
      "2027-09-06", "2027-10-11", "2027-11-11", "2027-11-25", "2027-11-26", "2027-12-24", "2027-12-31"]],
    [2028, ["2028-01-17", "2028-02-21", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04",
      "2028-10-09", "2028-11-10", "2028-11-23", "2028-11-24", "2028-12-25"]],
  ])("computes observed federal holidays and day after Thanksgiving for %i", (year, dates) => {
    expect(holidayDates(year)).toEqual(dates);
  });

  it("separates holidays, weekends, and send days", () => {
    for (const [d, hol, send, next] of [
      ["2027-12-31", true, false, "2028-01-03"], ["2028-01-03", false, true, "2028-01-03"],
      ["2028-11-11", false, false, "2028-11-13"], ["2026-11-25", false, true, "2026-11-25"],
      ["2026-11-26", true, false, "2026-11-30"], ["2026-11-27", true, false, "2026-11-30"],
      ["2026-11-28", false, false, "2026-11-30"], ["2026-11-30", false, true, "2026-11-30"],
      ["2026-12-25", true, false, "2026-12-28"], ["2026-07-03", true, false, "2026-07-06"],
    ] as const) {
      expect([isHoliday(d), isSendDay(d), nextSendDay(d)], d).toEqual([hol, send, next]);
    }
  });

  it.each<[string, string, boolean, { windowStartMin: number; windowEndMin: number }?]>([
    ["2026-11-25T17:00:00Z", LA, true, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-11-26T17:00:00Z", LA, false, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-11-27T17:00:00Z", LA, false, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-11-30T17:00:00Z", LA, true, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-12-24T17:00:00Z", LA, true, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-12-25T17:00:00Z", LA, false, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-12-28T17:00:00Z", LA, true, { windowStartMin: 480, windowEndMin: 630 }],
    ["2026-11-27T03:00:00Z", LA, false], ["2026-11-26T05:00:00Z", LA, true],
    ["2026-11-25T20:30:00Z", "Pacific/Auckland", false], ["2026-11-28T07:00:00Z", LA, false],
    ["2026-11-30T00:00:00Z", "Asia/Tokyo", true], ["2026-11-30T00:00:00Z", LA, false],
  ])("mayStartSend(%s, %s) -> %s", (iso, tz, expected, win) => { expect(may(iso, tz, win)).toBe(expected); });
});
