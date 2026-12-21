import { describe, expect, it } from "vitest";
import { addDays, formatTime, startOfZonedDay, zonedDateKey, zonedTimeToUtc } from "../src/lib/time";

const MINUTE = 60_000;
const ZONES = [ "America/Santiago", "America/Havana", "America/Asuncion", "Asia/Beirut",
  "America/New_York", "Europe/London", "Australia/Lord_Howe", "UTC", ];
describe("time helpers", () => { it.each([
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00:00.000Z"], ["America/Santiago", "2027-09-05", "2027-09-05T04:00:00.000Z"],
    ["America/Havana", "2026-03-08", "2026-03-08T05:00:00.000Z"], ["America/Santiago", "2026-04-05", "2026-04-05T04:00:00.000Z"],
    ["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z"], ["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z"],
  ])("startOfZonedDay %s %s -> %s", (zone, day, expected) => { const start = startOfZonedDay(day, zone);
    expect([start.toISOString(), zonedDateKey(start, zone), zonedDateKey(start.getTime() - MINUTE, zone)])
      .toEqual([expected, day, addDays(day, -1)]);
  });
  it.each(ZONES)("every day of 2026-2027 in %s starts at local midnight boundary", (zone) => {
    for (let day = "2026-01-01"; day < "2028-01-01"; day = addDays(day, 1)) {
      const start = startOfZonedDay(day, zone).getTime();
      expect([zonedDateKey(start, zone), zonedDateKey(start - MINUTE, zone)], `${zone} ${day}`).toEqual([day, addDays(day, -1)]);
    } });
  it("handles zonedTimeToUtc DST gaps/repeats and disambiguates formatTime", () => { expect([
      zonedTimeToUtc(2026, 10, 20, 600, "America/New_York").toISOString(),
      zonedTimeToUtc(2026, 11, 1, 90, "America/New_York").toISOString(),
      zonedTimeToUtc(2026, 3, 8, 150, "America/New_York").toISOString(),
    ]).toEqual(["2026-10-20T14:00:00.000Z", "2026-11-01T05:30:00.000Z", "2026-03-08T07:00:00.000Z"]);
    expect([ formatTime("2026-11-01T05:30:00.000Z", "America/New_York"), formatTime("2026-11-01T06:30:00.000Z", "America/New_York"),
      formatTime("2026-04-05T02:30:00.000Z", "America/Santiago"), formatTime("2026-04-05T03:30:00.000Z", "America/Santiago"),
      formatTime("2026-11-01T07:30:00.000Z", "America/New_York"), formatTime("2026-10-20T14:00:00.000Z", "America/New_York"),
    ]).toEqual(["1:30 AM EDT", "1:30 AM EST", "11:30 PM GMT-3", "11:30 PM GMT-4", "2:30 AM", "10:00 AM"]);
  });
});
