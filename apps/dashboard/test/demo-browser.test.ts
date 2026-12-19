// browser-tasks.md BT-3, BT-9, BT-12: demo adapter, copy helpers, and Agents screen card.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { BROWSER_STOP_REASONS, browserRunDetailSchema, browserRunSchema, browserStatusSchema, type BrowserStatus } from "@zs/contracts";
import { BrowserTasksCard } from "../src/components/agents/browser-tasks";
import { DEMO_OWNER, DEMO_STAFF } from "../src/lib/api/demo/seed";
import { BROWSER_BLOCKED_WORDS, BROWSER_STOP_WORDS, monthLabel, recentMonths, stopSentence } from "../src/lib/browser-tasks";
import { demoKit, DEMO_NOW, failure, has, lacks, renderClean, stripHtml } from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));

describe("demo adapter: website tasks", () => {
  it("reports status without secrets, runs 5 steps/2 PDFs, replays keys, and 404s unknown runs", async () => {
    const { api, key } = demoKit();
    const status = browserStatusSchema.parse(await api.getBrowserStatus());
    expect(status).toMatchObject({ blockedBy: null, killed: null, runsToday: 0, settings: { enabled: true } });
    expect(status.targets[0]).toMatchObject({ enabled: true, hasCredentials: true });
    expect(JSON.stringify(status)).not.toMatch(/password|secret/i);

    const same = key();
    const target = status.targets[0]!;
    const run = browserRunSchema.parse(await api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, same));
    expect(run).toMatchObject({ status: "completed", stopReason: null, steps: 5, artifactCount: 2, month: "2026-09" });
    expect((await api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, same)).id).toBe(run.id);
    const detail = browserRunDetailSchema.parse(await api.getBrowserRun(run.id));
    expect(detail.events.map((e) => e.action)).toEqual(["sign_in", "open", "set_date_filter", "download", "stop"]);
    expect(detail.artifacts.map((f) => f.name)).toEqual(["2026-09-001.pdf", "2026-09-002.pdf"]);
    expect((await api.listBrowserRuns()).map((i) => i.id)).toEqual([run.id]);
    expect(await api.getBrowserStatus()).toMatchObject({ runsToday: 1, costTodayMicros: 50 });
    for (const id of ["not-an-id", "00000000-0000-4000-8000-0000000000ff"]) {
      expect((await failure(api.getBrowserRun(id)))?.kind).toBe("not_found");
    }
  });

  it("enforces staff permissions, kill/resume, daily cap, global kill, stale revision, and disabled target", async () => {
    const { api, key } = demoKit();
    const target = (await api.getBrowserStatus()).targets[0]!;
    api.actAs("staff");
    const stopped = await api.killBrowser({ note: "wrong supplier" }, key());
    expect(stopped).toMatchObject({ blockedBy: "tenant_killed", killed: { by: DEMO_STAFF.userId, note: "wrong supplier" } });
    expect((await failure(api.resumeBrowser(key())))?.kind).toBe("forbidden");
    expect((await failure(api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, key())))?.kind).toBe("forbidden");
    const settings = { expectedRevision: 1, enabled: false, maxRunsPerDay: 1, maxCostMicrosPerDay: 0 };
    expect((await failure(api.updateBrowserSettings(settings, key())))?.kind).toBe("forbidden");
    api.actAs("owner");
    expect((await api.killBrowser({ note: "second" }, key())).killed?.note).toBe("wrong supplier");
    expect((await failure(api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, key())))?.reason).toBe("tenant_killed");
    expect((await api.resumeBrowser(key())).killed).toBeNull();
    expect(DEMO_OWNER.userId).not.toBe(DEMO_STAFF.userId);

    const saved = await api.updateBrowserSettings({ ...settings, enabled: true, maxCostMicrosPerDay: 5_000_000 }, key());
    expect(saved.revision).toBe(2);
    expect((await failure(api.updateBrowserSettings({ ...settings, enabled: true }, key())))?.reason).toBe("stale_revision");
    await api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, key());
    expect((await failure(api.requestBrowserRun({ targetId: target.id, month: "2026-08" }, key())))?.reason).toBe("daily_cap");
    api.setGlobalBrowserKill(true);
    expect((await api.getBrowserStatus()).blockedBy).toBe("global_killed");
    const t2 = demoKit();
    const target2 = (await t2.api.getBrowserStatus()).targets[0]!;
    const disabled = await t2.api.saveBrowserTarget({
      targetId: target2.id, expectedRevision: target2.revision, name: target2.name, taskKind: target2.taskKind,
      allowedOrigins: target2.allowedOrigins, allowedPaths: target2.allowedPaths, assetPaths: [], signInPath: "/login", enabled: false,
    }, t2.key());
    expect(disabled).toMatchObject({ enabled: false, revision: target2.revision + 1 });
    expect((await failure(t2.api.requestBrowserRun({ targetId: target2.id, month: "2026-09" }, t2.key())))?.reason)
      .toBe("target_disabled");
  });
});

describe("website task words and card", () => {
  it("words stop/blocked reasons and lists recent months across year boundaries", () => {
    for (const r of BROWSER_STOP_REASONS) expect(BROWSER_STOP_WORDS[r]).toMatch(/\w/);
    expect(Object.keys(BROWSER_BLOCKED_WORDS).sort()).toEqual(["cost_cap", "daily_cap", "disabled", "global_killed", "tenant_killed"]);
    expect(stopSentence({ status: "stopped", stopReason: "write_refused" }))
      .toBe("Stopped because the page asked it to change something, and website tasks only read.");
    expect(stopSentence({ status: "completed", stopReason: null })).toBeNull();
    expect(monthLabel("2026-09")).toBe("September 2026");
    expect(recentMonths(new Date("2026-02-10T00:00:00.000Z"), 4)).toEqual(["2026-02", "2026-01", "2025-12", "2025-11"]);
  });

  const renderCard = async (patch: Partial<BrowserStatus> = {}, staff = false) => {
    const base = await demoKit().api.getBrowserStatus();
    return renderClean(h(BrowserTasksCard), {
      staff,
      fill: (c) => { c.setQueryData(keys.browser, { ...base, ...patch }); c.setQueryData(keys.browserRuns, []); },
    });
  };

  it("handles owner ready, stopped, and staff read-only card states", async () => {
    has(stripHtml(await renderCard()), "It only reads", "Ready", "It can run now.", "Stop website tasks",
      "Save invoices now", "Cascade Dental Supply", "No runs yet");
    const stoppedHtml = await renderCard({
      blockedBy: "tenant_killed", killed: { at: DEMO_NOW.toISOString(), by: DEMO_OWNER.userId, note: "check the supplier" },
    });
    const stopped = stripHtml(stoppedHtml);
    has(stopped, "Stopped", "Website tasks are stopped. An owner can resume them.", "check the supplier", "Resume website tasks");
    lacks(stopped, "Stop website tasks");
    expect(stoppedHtml).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Save invoices now/);
    const staffText = stripHtml(await renderCard({}, true));
    has(staffText, "Stop website tasks"); lacks(staffText, "Save invoices now");
  });
});
