// agents.md G-3..G-15: follow-up agent copy, settings form, and Inbox author names.
import { describe, expect, it } from "vitest";
import { DEFAULT_FOLLOW_UP_SETTINGS, followUpSkipReasonSchema, followUpStopReasonSchema } from "@zs/contracts";
import { runCounts } from "../src/components/agents/agents-view";
import { actorName, AGENT_AUTHOR } from "../src/components/inbox/inbox-view";
import {
  agentState, blockedSentence, costLine, dollars, minuteLabel, quietHoursLabel, readSettingsForm, SKIP_REASONS,
  STOP_REASONS, timeToMinute, timeZoneChoices, toSettingsForm,
} from "../src/lib/agents";
import { AGENT_ID, followUpStatus } from "./dashboard-kit";

describe("agent copy, settings form, and Inbox authors", () => {
  it("words reasons, states, quiet hours, cost caps, run counts, and authors (G-15)", () => {
    for (const r of followUpStopReasonSchema.options) expect(STOP_REASONS[r]).toMatch(/\w/);
    for (const r of followUpSkipReasonSchema.options) expect(SKIP_REASONS[r]).toMatch(/\w/);
    const killed = { at: "2026-10-20T12:00:00.000Z", by: AGENT_ID, note: null };
    expect([agentState(followUpStatus()), agentState(followUpStatus({ canDraft: false, blockedBy: "quiet_hours" })).label,
      agentState(followUpStatus({ settings: { ...followUpStatus().settings, enabled: false },
        canDraft: false, blockedBy: "disabled" })).label,
      agentState(followUpStatus({ killed, canDraft: false, blockedBy: "tenant_killed" })).label,
      agentState(followUpStatus({ killed, globalKilled: true, canDraft: false, blockedBy: "global_killed" })).label])
      .toEqual([{ label: "On", tone: "success" }, "On, waiting", "Off", "Stopped", "Paused by support"]);
    expect([blockedSentence(followUpStatus()), blockedSentence(followUpStatus({ canDraft: false, blockedBy: "quiet_hours" })),
      quietHoursLabel({ quietStartMinute: 600, quietEndMinute: 600, timeZone: "UTC" }), [0, 59, 720, 1439].map(minuteLabel)])
      .toEqual([null, "It is quiet hours (9:00 PM to 8:00 AM, Eastern Time (New York)). It drafts again when they end.",
        "No quiet hours", ["12:00 AM", "12:59 AM", "12:00 PM", "11:59 PM"]]);
    expect(blockedSentence(followUpStatus({ canDraft: false, blockedBy: "daily_cap" })))
      .toMatch(/^It drafted 10 follow-ups in the last 24 hours/);
    expect([[0, 1, 87, 10_000, 10_001, 250_000, 1_000_000, 12_340_000].map(dollars), costLine(followUpStatus()),
      costLine(followUpStatus({ costSpentMicros: 800_000, costWarning: true })),
      blockedSentence(followUpStatus({ canDraft: false, blockedBy: "cost_cap", costSpentMicros: 1_000_000 })),
      runCounts({ considered: 0, drafted: 0, skipped: 0 }), runCounts({ considered: 3, drafted: 1, skipped: 2 }),
      runCounts({ considered: 2, drafted: 2, skipped: 0 })]).toEqual([
      ["$0.00", "$0.01", "$0.01", "$0.01", "$0.02", "$0.25", "$1.00", "$12.34"],
      { text: "Writing service cost in the last 24 hours: $0.00 of $1.00.", warning: false },
      { text: "Writing service cost in the last 24 hours: $0.80 of $1.00. That is over 80% of the limit.", warning: true },
      "The writing service cost $1.00 in the last 24 hours, its daily limit of $1.00. It drafts again as that cost drops.",
      "Nothing to follow up.", "Drafted 1 follow-up, skipped 2.", "Drafted 2 follow-ups, skipped 0."]);

    const me = "9a1b3c5d-7e9f-4a1b-8c2d-000000000001", other = "9a1b3c5d-7e9f-4a1b-8c2d-000000000009";
    expect([actorName({ userId: AGENT_ID, email: "mara@haldenrowe.example" }, AGENT_ID),
      actorName({ userId: AGENT_ID, email: null }, AGENT_ID), actorName({ userId: other, email: null }, AGENT_ID),
      actorName({ userId: AGENT_ID, email: null }, null), actorName(null, AGENT_ID),
      actorName({ userId: me, email: "viewer@example.test" }, AGENT_ID, me), actorName({ userId: me, email: null }, null, me),
      actorName({ userId: AGENT_ID, email: "mara@haldenrowe.example" }, AGENT_ID, me),
      actorName({ userId: AGENT_ID, email: null }, AGENT_ID, me), actorName(null, AGENT_ID, me)]).toEqual([
      "mara@haldenrowe.example", AGENT_AUTHOR, "a former team member", "a former team member", "a former team member",
      "you", "you", "mara@haldenrowe.example", AGENT_AUTHOR, "a former team member"]);
  });

  it("round-trips settings, flags out-of-bounds fields, and lists zones", () => {
    const settings = { ...DEFAULT_FOLLOW_UP_SETTINGS, quietStartMinute: 1290, timeZone: "Europe/Berlin" };
    const form = toSettingsForm(settings);
    expect(form).toMatchObject({ quietStart: "21:30", quietEnd: "08:00", maxDraftsPerDay: "10" });
    expect(readSettingsForm(form)).toEqual({ ok: true, settings });
    const bad = readSettingsForm({ ...toSettingsForm(DEFAULT_FOLLOW_UP_SETTINGS), maxDraftsPerDay: "0", maxDraftsPerContact: "11",
      contactWindowHours: "1.5", waitHours: "", lookbackDays: "91", quietStart: "", quietEnd: "25:00", timeZone: "Mars/Base" });
    expect(!bad.ok && bad.fields.sort()).toEqual(["contactWindowHours", "lookbackDays", "maxDraftsPerContact", "maxDraftsPerDay",
      "quietEnd", "quietStart", "timeZone", "waitHours"]);
    const zones = timeZoneChoices("America/New_York");
    expect([timeToMinute("00:00"), timeToMinute("23:59"), timeToMinute("9:00"), zones[0],
      zones.includes("America/New_York"), zones.every((z) => z === "UTC" || z.includes("/"))])
      .toEqual([0, 1439, Number.NaN, "UTC", true, true]);
  });
});
