// U1-9: relativeTime uses calendar days in the given display zone.
import { describe, expect, it } from "vitest";
import { relativeTime } from "../src/lib/utils";

const NY = "America/New_York";
const NOW = Date.parse("2026-10-22T13:00:00.000Z");

describe("relativeTime", () => { it.each([
    ["2026-10-22T12:59:40.000Z", NOW, NY, "Just now"], ["2026-10-22T12:15:00.000Z", NOW, NY, "45 min ago"],
    ["2026-10-22T05:00:00.000Z", NOW, NY, "8 h ago"], ["2026-10-21T23:00:00.000Z", NOW, NY, "Yesterday"],
    ["2026-10-21T02:30:00.000Z", NOW, NY, "2 days ago"],
    ["2026-10-21T13:00:00.000Z", Date.parse("2026-10-23T03:30:00.000Z"), NY, "Yesterday"],
    ["2026-10-22T03:30:00.000Z", NOW, NY, "Yesterday"], ["2026-10-22T03:30:00.000Z", NOW, "Asia/Tokyo", "10 h ago"],
  ])("%s @ %s (%s) -> %s", (at, now, zone, expected) => { expect(relativeTime(at, now, zone)).toBe(expected); });
});
