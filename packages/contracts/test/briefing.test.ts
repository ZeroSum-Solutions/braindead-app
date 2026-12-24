import { describe, expect, it } from "vitest";
import {
  BRIEFING_LINE_KINDS, BRIEFING_LINES, BRIEFING_QUIET, SEAT_CATALOG, briefingLine, briefingLineSchema, briefingText,
} from "../src/index.js";

describe("briefing lines (inbox-home.md H-11)", () => {
  it("accepts the server's own text for every kind and refuses a text with another figure", () => {
    for (const kind of BRIEFING_LINE_KINDS) for (const n of [1, 2, 10, 1_234]) {
      const line = briefingLine(kind, n), ok = (text: string) => briefingLineSchema.safeParse({ ...line, text }).success;
      expect(briefingLineSchema.parse(line)).toEqual(line);
      expect([ok(line.text.replace(String(n), String(n + 1))), ok(line.text.replace(String(n), "")), ok(`${line.text} ${n} more.`),
        ok(line.text.replace(String(n), `${n}.5`)), ok(line.text.replace(String(n), "٣")), ok(`Only ${n}!`)], line.text)
        .toEqual([false, false, false, false, false, true]);
    }
    expect(briefingLineSchema.safeParse({ ...briefingLine("threads", 1), count: 0, text: "0" }).success).toBe(false);
  });
  it("says each seat's work under a seat that has agents, and reads the lines in order", () => {
    for (const { seat } of Object.values(BRIEFING_LINES)) if (seat) expect(SEAT_CATALOG[seat].agentKinds.length).toBeGreaterThan(0);
    expect(briefingText({ lines: [briefingLine("approvals", 1), briefingLine("new_leads", 2)], setup: null }))
      .toBe("1 approval waits for you. 2 new leads.");
    expect(briefingText({ lines: [], setup: null })).toBe(BRIEFING_QUIET);
  });
});
