// browser-tasks.md BT-3..BT-12, agents.md G-2..G-15: demo adapter website tasks & follow-up agent.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_STOP_REASONS, browserRunDetailSchema, browserRunSchema, browserStatusSchema,
  followUpRunDetailSchema, followUpRunPageSchema, followUpStatusSchema, type BrowserStatus,
} from "@zs/contracts";
import { BrowserTasksCard } from "../src/components/agents/browser-tasks";
import { isSettingsChanged } from "../src/lib/api/errors";
import { DEMO_AGENT_ACTOR_ID, DEMO_FOLLOW_UP_SUBJECT, DEMO_OWNER, DEMO_STAFF } from "../src/lib/api/demo/seed";
import { BROWSER_BLOCKED_WORDS, BROWSER_STOP_WORDS, monthLabel, recentMonths, stopSentence } from "../src/lib/browser-tasks";
import { demoKit, DEMO_NOW, expectFail, expectFails, fail, has, lacks, lacksRe, matches, renderData, stripHtml } from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/agents", useSearchParams: () => new URLSearchParams(),
}));
const settingsOf = async (api: ReturnType<typeof demoKit>["api"]) => {
  const s = await api.getFollowUpStatus(); return { ...s.settings, expectedRevision: s.revision };
};

describe("demo adapter: website tasks and follow-up agent (BT-3..BT-12, G-2..G-15)", () => {
  it("website tasks: status/secrets, 5 steps/2 PDFs, permissions, kill/caps/CAS, copy, and card", async () => {
    const { api, key } = demoKit(), status = browserStatusSchema.parse(await api.getBrowserStatus()), target = status.targets[0]!;
    expect(status).toMatchObject({ blockedBy: null, killed: null, runsToday: 0, settings: { enabled: true } });
    expect(target).toMatchObject({ enabled: true, hasCredentials: true }); lacksRe(JSON.stringify(status), /password|secret/i);
    const same = key(), run = browserRunSchema.parse(await api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, same));
    const detail = browserRunDetailSchema.parse(await api.getBrowserRun(run.id));
    expect(run).toMatchObject({ status: "completed", stopReason: null, steps: 5, artifactCount: 2, month: "2026-09" });
    expect(await api.getBrowserStatus()).toMatchObject({ runsToday: 1, costTodayMicros: 50 });
    // The run's cost is on the shared budget. The next run stops when no step fits, and then none can start.
    const shared = (await api.getFollowUpStatus()).companyBudget!;
    expect(shared).toEqual({ spentMicros: 50, capMicros: 1_000_000, warning: false });
    const short = demoKit(), again = () => short.api.requestBrowserRun({ targetId: target.id, month: "2026-08" }, short.key());
    short.api.setOtherAgentSpend(shared.capMicros - 29); expect((await short.api.getBrowserStatus()).blockedBy).toBeNull();
    const halted = browserRunSchema.parse(await again());
    expect(halted).toMatchObject({ status: "stopped", stopReason: "company_budget", steps: 2, costMicros: 20, artifactCount: 0 });
    expect((await short.api.getBrowserStatus()).blockedBy).toBe("company_budget");
    await expectFail(again(), { reason: "company_budget" });
    expect([(await api.requestBrowserRun({ targetId: target.id, month: "2026-09" }, same)).id,
      detail.events.map((e) => e.action), detail.artifacts.map((f) => f.name), (await api.listBrowserRuns()).map((i) => i.id)])
      .toEqual([run.id, ["sign_in", "open", "set_date_filter", "download", "stop"], ["2026-09-001.pdf", "2026-09-002.pdf"], [run.id]]);
    await expectFails([["not-an-id", { kind: "not_found" }], ["00000000-0000-4000-8000-0000000000ff", { kind: "not_found" }]]
      .map(([id, m]) => [api.getBrowserRun(id as string), m as Record<string, unknown>]));

    const b = demoKit(), bt = (await b.api.getBrowserStatus()).targets[0]!;
    const settings = { expectedRevision: 1, enabled: false, maxRunsPerDay: 1, maxCostMicrosPerDay: 0 };
    b.api.actAs("staff");
    expect(await b.api.killBrowser({ note: "wrong supplier" }, b.key()))
      .toMatchObject({ blockedBy: "tenant_killed", killed: { by: DEMO_STAFF.userId, note: "wrong supplier" } });
    await expectFails([[b.api.resumeBrowser(b.key()), { kind: "forbidden" }],
      [b.api.requestBrowserRun({ targetId: bt.id, month: "2026-09" }, b.key()), { kind: "forbidden" }],
      [b.api.updateBrowserSettings(settings, b.key()), { kind: "forbidden" }]]);
    b.api.actAs("owner");
    expect([(await b.api.killBrowser({ note: "second" }, b.key())).killed?.note, DEMO_OWNER.userId !== DEMO_STAFF.userId])
      .toEqual(["wrong supplier", true]);
    await expectFail(b.api.requestBrowserRun({ targetId: bt.id, month: "2026-09" }, b.key()), { reason: "tenant_killed" });
    expect([(await b.api.resumeBrowser(b.key())).killed,
      (await b.api.updateBrowserSettings({ ...settings, enabled: true, maxCostMicrosPerDay: 5_000_000 }, b.key())).revision])
      .toEqual([null, 2]);
    await b.api.requestBrowserRun({ targetId: bt.id, month: "2026-09" }, b.key());
    const t2 = demoKit(), target2 = (await t2.api.getBrowserStatus()).targets[0]!;
    expect(await t2.api.saveBrowserTarget({
      targetId: target2.id, expectedRevision: target2.revision, name: target2.name, taskKind: target2.taskKind,
      allowedOrigins: target2.allowedOrigins, allowedPaths: target2.allowedPaths, assetPaths: [], signInPath: "/login", enabled: false,
    }, t2.key())).toMatchObject({ enabled: false, revision: target2.revision + 1 });
    await expectFails([
      [b.api.updateBrowserSettings({ ...settings, enabled: true }, b.key()), { reason: "stale_revision" }],
      [b.api.requestBrowserRun({ targetId: bt.id, month: "2026-08" }, b.key()), { reason: "daily_cap" }],
      [t2.api.requestBrowserRun({ targetId: target2.id, month: "2026-09" }, t2.key()), { reason: "target_disabled" }],
    ]);
    b.api.setGlobalBrowserKill(true); expect((await b.api.getBrowserStatus()).blockedBy).toBe("global_killed");
    for (const r of BROWSER_STOP_REASONS) expect(BROWSER_STOP_WORDS[r]).toMatch(/\w/);
    expect([Object.keys(BROWSER_BLOCKED_WORDS).sort(), stopSentence({ status: "stopped", stopReason: "write_refused" }),
      stopSentence({ status: "completed", stopReason: null }), monthLabel("2026-09"),
      recentMonths(new Date("2026-02-10T00:00:00.000Z"), 4)]).toEqual([
      ["company_budget", "cost_cap", "daily_cap", "disabled", "global_killed", "tenant_killed"],
      "Stopped because the page asked it to change something, and website tasks only read.", null, "September 2026",
      ["2026-02", "2026-01", "2025-12", "2025-11"]]);
    const base = await demoKit().api.getBrowserStatus();
    const card = (patch: Partial<BrowserStatus> = {}, staff = false, runs: unknown[] = [], capMicros = 1_000_000) =>
      renderData(h(BrowserTasksCard), [[keys.browser, { ...base, ...patch }], [keys.browserRuns, runs],
        [keys.followUp, { companyBudget: { spentMicros: capMicros, capMicros, warning: false } }]], { staff });
    const full = stripHtml(card({ blockedBy: "company_budget" }, false, [halted]));
    has(full, "Limit reached", "Your agents and website tasks together leave too little of the company's daily limit for a website task. It can run again as that cost drops. If it still can't after a day, your plan's limit is too small for it.",
      "Stopped because your agents and website tasks together reached the company's daily limit.");
    const locked = stripHtml(card({ blockedBy: "company_budget" }, false, [], 0));
    has(locked, "Your business is read-only until billing is fixed. Open Account, then Plan."); lacks(locked, "It can run again");
    has(stripHtml(card()), "It only reads", "Ready", "It can run now.", "Stop website tasks",
      "Save invoices now", "Cascade Dental Supply", "No runs yet");
    const stoppedHtml = card({
      blockedBy: "tenant_killed", killed: { at: DEMO_NOW.toISOString(), by: DEMO_OWNER.userId, note: "check the supplier" },
    });
    const stopped = stripHtml(stoppedHtml), staffText = stripHtml(card({}, true));
    has(stopped, "Stopped", "Website tasks are stopped. An owner can resume them.", "check the supplier", "Resume website tasks");
    lacks(stopped, "Stop website tasks"); matches(stoppedHtml, /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Save invoices now/);
    has(staffText, "Stop website tasks"); lacks(staffText, "Save invoices now");
  });

  it("follow-up agent: blocker order, run paging, drafting, kill/cap/cost, permissions, CAS, and idempotency", async () => {
    expect(followUpStatusSchema.parse(await demoKit().api.getFollowUpStatus())).toMatchObject({
      revision: 2, killed: null, globalKilled: false, canDraft: true, blockedBy: null,
      settings: { enabled: true, timeZone: "America/New_York", quietStartMinute: 1260, quietEndMinute: 480 },
    });
    const q = demoKit(new Date("2026-10-19T06:00:00.000Z")); // 02:00 NY
    const q1 = (await q.api.getFollowUpStatus()).blockedBy;
    await q.api.killFollowUp({}, q.key()); const q2 = (await q.api.getFollowUpStatus()).blockedBy;
    await q.api.updateFollowUpSettings({ ...(await settingsOf(q.api)), enabled: false }, q.key());
    const q3 = (await q.api.getFollowUpStatus()).blockedBy; q.api.setGlobalAgentKill(true);
    expect([q1, q2, q3]).toEqual(["quiet_hours", "tenant_killed", "disabled"]);
    expect(await q.api.getFollowUpStatus()).toMatchObject({ globalKilled: true, canDraft: false, blockedBy: "global_killed" });

    const { api, key } = demoKit(), first = await api.listFollowUpRuns({ limit: 2 });
    followUpRunPageSchema.parse({ ...first, limit: 2, offset: 0, nextOffset: null });
    const rest = await api.listFollowUpRuns({ cursor: first.nextCursor! });
    expect([first.items.map((r) => r.status), first.items[1], rest.nextCursor, rest.items.length,
      followUpRunDetailSchema.parse(await api.getFollowUpRun(rest.items[0]!.id)).decisions.map((d) => d.outcome),
      (await api.getFollowUpRun(first.items[0]!.id)).decisions.map((d) => d.reason)]).toEqual([
      ["completed", "stopped"], expect.objectContaining({ stopReason: "tenant_killed", considered: 0 }),
      null, 1, ["drafted"], ["answered", "answered"]]);
    expect(await api.getFollowUpStatus()).toMatchObject({ costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false });
    const run = followUpRunDetailSchema.parse(await api.startFollowUpRun(key()));
    expect(run).toMatchObject({ status: "completed", requestedBy: DEMO_OWNER.userId, considered: 1, drafted: 1, skipped: 0 });
    const [dec] = run.decisions, linnea = (await api.listThreads({ limit: 100 })).items.find((t) => t.contactId === dec!.contactId)!;
    const reply = (await api.getThread(linnea.id)).entries.find((e) => e.type === "reply");
    expect(reply?.type === "reply" && reply.reply).toMatchObject({ id: dec!.replyId, status: "draft",
      subject: DEMO_FOLLOW_UP_SUBJECT, draftedBy: { userId: DEMO_AGENT_ACTOR_ID, email: null }, approvedAt: null });
    expect(await api.startFollowUpRun(key())).toMatchObject({ status: "completed", considered: 0 });
    const after = followUpStatusSchema.parse(await api.getFollowUpStatus());
    expect([linnea.name, linnea.drafts, (await api.listFollowUpRuns()).items[0]!.id !== run.id,
      after.costSpentMicros > 0, after.costSpentMicros % 87]).toEqual(["Linnea Castellanos", 1, true, true, 0]);
    await api.killFollowUp({ note: "Checking the wording" }, key());
    expect(await api.startFollowUpRun(key()))
      .toMatchObject({ status: "stopped", stopReason: "tenant_killed", considered: 0, decisions: [] });
    await api.resumeFollowUp(key());
    await api.updateFollowUpSettings({ ...(await settingsOf(api)), maxDraftsPerDay: 1 }, key());
    expect((await api.getFollowUpStatus()).blockedBy).toBe("daily_cap");
    expect(await api.startFollowUpRun(key())).toMatchObject({ status: "stopped", stopReason: "daily_cap" });
    api.setFollowUpModel(false);
    await expectFails([[api.getFollowUpRun("00000000-0000-4000-8000-999999999999"), { kind: "not_found" }],
      [api.getFollowUpRun("../x"), { kind: "not_found" }], [api.startFollowUpRun(key()), { kind: "not_found", status: 404 }]]);

    const p = demoKit(); await p.api.startFollowUpRun(p.key());
    const draft = (await p.api.getFollowUpRun((await p.api.listFollowUpRuns()).items[0]!.id)).decisions[0]!;
    const seen: string[] = [], off = p.api.onActorChange(() => seen.push(p.api.currentActor().role));
    p.api.actAs("staff"); expect(p.api.currentActor()).toEqual({ role: "staff", userId: DEMO_STAFF.userId });
    const input = await settingsOf(p.api);
    const stp = await p.api.killFollowUp({ note: "Wrong tone" }, p.key());
    expect(stp).toMatchObject({ canDraft: false, blockedBy: "tenant_killed", killed: { by: DEMO_STAFF.userId, note: "Wrong tone" } });
    await expectFails([[p.api.updateFollowUpSettings({ ...input, maxDraftsPerDay: 3 }, p.key()), { kind: "forbidden", status: 403 }],
      [p.api.startFollowUpRun(p.key()), { kind: "forbidden", status: 403 }],
      [p.api.approveReply(draft.replyId!, p.key()), { kind: "forbidden", status: 403 }],
      [p.api.resumeFollowUp(p.key()), { kind: "forbidden" }]]);
    expect((await p.api.killFollowUp({ note: "Again" }, p.key())).killed).toEqual(stp.killed);
    p.api.actAs("owner"); off(); p.api.actAs("staff"); expect(seen).toEqual(["staff", "owner"]); p.api.actAs("owner");
    expect(await p.api.resumeFollowUp(p.key())).toMatchObject({ killed: null, canDraft: true });
    expect(await p.api.approveReply(draft.replyId!, p.key())).toMatchObject({ status: "approved", approvedBy: DEMO_OWNER });
    const c = demoKit(), baseS = await settingsOf(c.api); c.api.editAgentSettingsElsewhere();
    const stale = await fail(c.api.updateFollowUpSettings({ ...baseS, waitHours: 48 }, c.key()));
    expect(isSettingsChanged(stale)).toBe(true);
    expect(stale).toMatchObject({ reason: "stale_revision", details: { currentRevision: 3 } });
    await expectFail(c.api.updateFollowUpSettings({ ...baseS, maxDraftsPerDay: 0, expectedRevision: 3 }, c.key()),
      { kind: "validation", field: "maxDraftsPerDay" });
    expect(await c.api.updateFollowUpSettings({ ...(await settingsOf(c.api)), waitHours: 48 }, c.key()))
      .toMatchObject({ revision: 4, settings: { waitHours: 48, maxDraftsPerDay: 15 } });
    const k2 = demoKit(), once = k2.key(), fresh = await settingsOf(k2.api);
    const f1 = await k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 30 }, once);
    expect(await k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 30 }, once)).toEqual(f1);
    await expectFail(k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 31 }, once), { reason: "idempotency_key_reused" });
    expect(k2.api.writeLog().filter((w) => w.operation === "agent.settings.update").map((w) => w.outcome))
      .toEqual(["applied", "replayed", "rejected"]);
  });
});
