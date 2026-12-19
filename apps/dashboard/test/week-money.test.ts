import { describe, expect, it } from "vitest";
import { formatAmountInput, parseAmount } from "../src/components/customers/deal-details-dialog";
import { weekRanges } from "../src/lib/time";
import { formatMinor } from "../src/lib/utils";

describe("weekRanges (inbox-home.md H-3)", () => {
  it("compares this week to last week across DST and preserves sub-minute precision", () => {
    const dst = weekRanges(Date.parse("2026-11-03T15:00:00.000Z"), "America/New_York", "monday");
    expect([ new Date(dst.thisWeek.from).toISOString(), new Date(dst.thisWeek.to).toISOString(),
      new Date(dst.lastWeek.from).toISOString(), new Date(dst.lastWeek.to).toISOString(), ]).toEqual([
      "2026-11-02T05:00:00.000Z", "2026-11-09T05:00:00.000Z", "2026-10-26T04:00:00.000Z", "2026-10-27T14:00:00.000Z", ]);
    const sun = weekRanges(Date.parse("2026-10-20T13:04:05.678Z"), "UTC", "sunday");
    expect([new Date(sun.lastWeek.to).toISOString(), new Date(sun.thisWeek.from).toISOString()])
      .toEqual(["2026-10-13T13:04:05.678Z", "2026-10-18T00:00:00.000Z"]);
  });
});

describe("money in minor units", () => { it("formats and parses USD/JPY amounts", () => {
    expect([formatMinor(640_000, "USD"), formatMinor(1_250, "USD"), formatMinor(5_000, "JPY")])
      .toEqual(["$6,400", "$12.50", "¥5,000"]);
    expect([ parseAmount("1,250.5", "USD"), parseAmount("$ 6400", "USD"), parseAmount("12.345", "USD"),
      parseAmount("-5", "USD"), parseAmount("abc", "USD"), parseAmount("5000", "JPY"), parseAmount("5000.5", "JPY"),
      formatAmountInput(125_050, "USD"), formatAmountInput(640_000, "USD"),
    ]).toEqual([125_050, 640_000, null, null, null, 5_000, null, "1250.50", "6400"]);
  });
});
