// UI audit U3 (Agents and Connections): server-rendered state copy and controls.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import type { FollowUpStatus } from "@zs/contracts";
import { ConnectionsView } from "../src/components/account/connections-view";
import { AgentsView } from "../src/components/agents/agents-view";
import { agentState, blockedSentence, quietHoursLabel, STOP_REASONS, zoneName } from "../src/lib/agents";
import type { CalendarConnection, ResourceSummary } from "../src/lib/api";
import { singleFlight } from "../src/lib/single-flight";
import { AGENT_ID, btnAttrs, followUpStatus, has, lacks, renderClean, stripHtml } from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/account/connections", useSearchParams: () => new URLSearchParams(),
}));
const killed = { at: "2026-10-20T12:00:00.000Z", by: AGENT_ID, note: null };
const renderAgents = (next: FollowUpStatus, staff = false) =>
  renderClean(h(AgentsView), { staff, fill: (c) => c.setQueryData(keys.followUp, next) });

describe("agents and connections screens (U3, A-10..A-15)", () => {
  it("U3-4: singleFlight runs one stop at a time and frees on resolve or reject", async () => {
    let calls = 0, finish = () => undefined as void;
    const guard = singleFlight(), task = () => new Promise<void>((r) => { calls += 1; finish = r; });
    expect([guard(task), guard(task), calls]).toEqual([true, false, 1]);
    finish(); await Promise.resolve(); await Promise.resolve();
    expect([guard(task), calls]).toEqual([true, 2]);
    const failing = singleFlight();
    expect(failing(() => Promise.reject(new Error("offline")))).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(failing(() => Promise.resolve())).toBe(true);
  });

  it("covers zone names, global/unrunnable/off/quiet/stopped states, long notes, and staff Resume/Connections", () => {
    expect([zoneName("America/New_York"), zoneName("UTC"),
      quietHoursLabel({ quietStartMinute: 1260, quietEndMinute: 480, timeZone: "America/New_York" })])
      .toEqual(["Eastern Time (New York)", "UTC", "9:00 PM to 8:00 AM, Eastern Time (New York)"]);
    const on = renderAgents(followUpStatus());
    has(on, '<option value="America/New_York" selected="">Eastern Time (New York)</option>'); lacks(on, "America/New York");
    expect(on).toMatch(/<fieldset[^>]*><legend[^>]*>Per customer<\/legend>.*Drafts at most.*Within this many hours.*<\/fieldset>/);
    expect(btnAttrs(on, "Stop the agent")).not.toMatch(/disabled=""/); expect(btnAttrs(on, "Run now")).not.toMatch(/disabled=""/);

    const paused = followUpStatus({ globalKilled: true, canDraft: false, blockedBy: "global_killed" });
    expect(agentState(paused)).toEqual({ label: "Paused by support", tone: "warn" });
    const pt = stripHtml(renderAgents(paused));
    has(pt, "Paused by support", "Why it can't draft right now: Support paused it. Nothing is drafted until support turns it back on.");
    expect(pt).not.toMatch(/It can draft now|>On</);
    for (const w of [pt, blockedSentence(paused)!, STOP_REASONS.global_killed]) {
      expect(w).not.toMatch(/every business|all businesses|this service/i);
    }
    expect([agentState(followUpStatus(), { runnable: false }), blockedSentence(followUpStatus(), { runnable: false })])
      .toEqual([{ label: "Can't draft yet", tone: "warn" }, "No writing service is connected yet, so it drafts nothing."]);
    const offStatus = followUpStatus({
      settings: { ...followUpStatus().settings, enabled: false }, canDraft: false, blockedBy: "disabled",
    });
    expect(agentState(offStatus, { runnable: false }).label).toBe("Off");
    const off = renderAgents(offStatus);
    expect(btnAttrs(off, "Stop the agent")).not.toMatch(/disabled=""/);
    expect(btnAttrs(off, "Stop the agent")).toMatch(/aria-describedby="stop-help"/);
    expect(btnAttrs(off, "Run now")).toMatch(/disabled=""/); expect(btnAttrs(off, "Run now")).toMatch(/aria-describedby="run-reason"/);
    has(stripHtml(off), "Run now works when the agent can draft. See why above.");
    const quiet = renderAgents(followUpStatus({ canDraft: false, blockedBy: "quiet_hours" }));
    expect(btnAttrs(quiet, "Stop the agent")).not.toMatch(/disabled=""/); expect(btnAttrs(quiet, "Run now")).toMatch(/disabled=""/);

    const longStop = followUpStatus({ killed: { ...killed, note: "x".repeat(400) }, canDraft: false, blockedBy: "tenant_killed" });
    expect([agentState(longStop), blockedSentence(longStop), STOP_REASONS.tenant_killed]).toEqual([
      { label: "Stopped", tone: "warn" }, "It is stopped. Nothing is drafted until an owner resumes it.", "the team stopped the agent",
    ]);
    const longHtml = renderAgents(longStop);
    expect(longHtml).toMatch(/<q [^>]*class="[^"]*line-clamp-3[^"]*"/); has(longHtml, "Show the whole note");
    lacks(renderAgents(followUpStatus({ killed: { ...killed, note: "Back Monday" }, canDraft: false, blockedBy: "tenant_killed" })),
      "Show the whole note");
    const stopped = followUpStatus({ killed, canDraft: false, blockedBy: "tenant_killed" });
    expect(btnAttrs(renderAgents(stopped, true), "Resume")).not.toMatch(/bg-primary/);
    expect(btnAttrs(renderAgents(stopped, false), "Resume")).toMatch(/bg-primary/);

    const res: ResourceSummary[] = [
      { id: "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61", name: "Front desk", timeZone: "America/New_York", slotLengthMinutes: 30 },
      { id: "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c62", name: "Studio", timeZone: "America/New_York", slotLengthMinutes: 30 },
    ];
    const conn = stripHtml(renderClean(h(ConnectionsView), {
      fill: (c) => {
        c.setQueryData(keys.resources, res); c.setQueryData<CalendarConnection[]>(keys.calendarConnections, []);
        c.setQueryData(keys.calendarPending, null);
      },
    }));
    has(conn, "Connect Google Calendar and Shopify here.");
    expect(conn).not.toMatch(
      /Fix anything marked here|The other accounts can't be changed here yet\.|You can't change this here yet\.|Instagram|go live/,
    );
  });
});
