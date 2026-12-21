// Setup model pure helpers (industry-templates.md IT-7, IT-8, IT-10).
import { INDUSTRY_TEMPLATES, industryTemplatePreview, type PipelineSummary } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { orderConnections } from "../src/lib/recommended-connections";
import { calendarConnected, dealTarget, durationLabel, hoursLines, initialZone } from "../src/lib/setup";

const pipe = (id: string, outcomes: ("open" | "won" | "lost")[]): PipelineSummary => ({ id, name: id, archivedStages: [],
  stages: outcomes.map((outcome, i) => ({ id: `${id}-s${i + 1}`, name: `Stage ${i + 1}`, position: i + 1, outcome })), });
const day = (weekday: number) => ({ weekday, windows: [{ startMinute: 540, endMinute: 1020 }] });
const wk = (id: keyof typeof INDUSTRY_TEMPLATES) => industryTemplatePreview(INDUSTRY_TEMPLATES[id]).resource.weekly;
describe("setup model", () => {
  it("formats hoursLines and resolves initialZone, dealTarget, orderConnections, durationLabel, calendarConnected", () => {
    expect([hoursLines(wk("jewelry")), hoursLines(wk("agency")), hoursLines(wk("fitness")), hoursLines([day(1), day(3), day(4)])]).toEqual([
      ["Mon–Fri 9:00 AM–5:00 PM", "Sat 10:00 AM–4:00 PM"], ["Mon–Fri 9:00 AM–5:00 PM"],
      ["Mon–Fri 6:00 AM–8:00 PM", "Sat 8:00 AM–2:00 PM"], ["Mon 9:00 AM–5:00 PM", "Wed–Thu 9:00 AM–5:00 PM"], ]);
    expect([initialZone("Europe/London", "America/Chicago"), initialZone(null, "America/Chicago")])
      .toEqual(["Europe/London", "America/Chicago"]);
    const seed = pipe("seed", ["open", "won"]);
    expect([ dealTarget([seed, pipe("tpl", ["won", "open", "open", "lost"])], "tpl"), dealTarget([seed], null),
      dealTarget([seed], "gone"), dealTarget([], null), dealTarget([pipe("closed", ["won", "lost"])], "closed"), ]).toEqual([
      { pipelineId: "tpl", stageId: "tpl-s2" }, { pipelineId: "seed", stageId: "seed-s1" },
      { problem: "no_pipeline" }, { problem: "no_pipeline" }, { problem: "no_open_stage" }, ]);
    expect([ orderConnections(["google_calendar"], ["shopify", "google_calendar"]),
      orderConnections(["google_calendar", "shopify", "stripe"], ["shopify", "google_calendar"]),
      orderConnections(["google_calendar", "shopify"], []), ]).toEqual([ [{ id: "google_calendar", recommended: true }],
      [{ id: "shopify", recommended: true }, { id: "google_calendar", recommended: true }, { id: "stripe", recommended: false }],
      [{ id: "google_calendar", recommended: false }, { id: "shopify", recommended: false }], ]);
    expect([durationLabel(45), durationLabel(720), durationLabel(60), durationLabel(86_400)])
      .toEqual(["45 minutes", "12 hours", "1 hour", "60 days"]);
    expect([ calendarConnected([{ resourceId: "r", status: "active" }], "r"),
      calendarConnected([{ resourceId: "r", status: "reauthorize" }], "r"),
      calendarConnected([{ resourceId: "r", status: "disconnected" }, { resourceId: "x", status: "active" }], "r"),
    ]).toEqual([true, false, false]);
  });
});
