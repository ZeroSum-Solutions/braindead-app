import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, expectDisabled, expectGone, expectNoSample, expectTexts, expectTids, expectValues,
  lnk, navTo, openPage, region, shot, statusText, tid, writes,
} from "./helpers";

// agents.md G-2..G-11 on the demo adapter (clock may be in quiet hours unless pinned).
const card = (p: Page) => region(p, "Inquiry follow-up");
const settings = (p: Page) => region(p, "Follow-up settings");
const runs = (p: Page) => p.getByRole("list", { name: "Runs" }).locator(":scope > li");
const openAgents = (p: Page) => openPage(p, "/agents", "Agents");
const revisit = async (p: Page) => { await navTo(p, "Inbox"); await navTo(p, "Agents"); };
const QUIET_RE =
  /^(It can draft now\.|Why it can't draft right now: It is quiet hours \(9:00 PM to 8:00 AM, Eastern Time \(New York\)\)\. .+)$/;

test("shows the agent's state, that drafts wait for approval, and its recent runs", async ({ page }, info) => {
  await openAgents(page);
  await expectNoSample(page.getByRole("main"));
  await expectTids(card(page), {
    "followup-state": /^On(, waiting)?$/, "followup-blocked": QUIET_RE,
    "followup-cost": /^Writing service cost in the last 24 hours: \$\d+\.\d\d of \$1\.00\./,
  });
  await expect(card(page)).toContainText("nobody has answered after 24 hours");
  await expect(tid(card(page), "approval-note"))
    .toContainText("Agent drafts wait in the Inbox for an owner's approval. Nothing is sent to a customer without it.");
  await expect(lnk(card(page), "Open the Inbox")).toHaveAttribute("href", "/inbox");
  await expect(tid(settings(page), "settings-saved")).toHaveText(/^Last saved /);
  await expect(runs(page)).toHaveCount(3);
  for (const [i, texts] of [
    [0, ["Finished", "Drafted 0 follow-ups, skipped 2.", "You started it"]], [1, ["Stopped"]], [2, ["Scheduled run"]],
  ] as const) await expectTexts(runs(page).nth(i), [...texts]);
  await expect(tid(runs(page).nth(1), "run-stop")).toHaveText("Stopped because the team stopped the agent.");

  const newest = runs(page).nth(0);
  await btn(newest, /^Show details/).click();
  await expect(btn(newest, /^Hide details/)).toHaveAttribute("aria-expanded", "true");
  await expectTexts(tid(newest, "run-detail"), [
    "Skipped Noor Haddad: someone on the team replied first.", "Skipped Marguerite Okafor: someone on the team replied first.",
  ]);
  await shot(page, "24-agents", info.project.name);

  const oldest = runs(page).nth(2);
  await btn(oldest, /^Show details/).click();
  const drafted = oldest.locator("[data-outcome=drafted]");
  await expect(drafted).toContainText("Drafted a follow-up for Marguerite Okafor. It waits in the Inbox for an owner's approval.");
  await lnk(drafted, "Marguerite Okafor").click();
  await expect(page).toHaveURL(/\/inbox\/c_5e0c1a2b-7d3f-4c8a-9b1e-000000000001$/);
  await expect(page.getByRole("article").getByRole("heading", { level: 2, name: "Marguerite Okafor" })).toBeVisible();
});

test("says support paused the agent, without naming other businesses", async ({ page }) => {
  await openAgents(page);
  await page.evaluate(() => window.__zsDemo!.setGlobalAgentKill(true));
  await revisit(page);
  await expectTids(card(page), {
    "followup-state": "Paused by support",
    "followup-blocked": "Why it can't draft right now: Support paused it. Nothing is drafted until support turns it back on.",
  });
  await expect(page.getByRole("main")).not.toContainText(/every business|all businesses|this service/);
  await expectDisabled(card(page), ["Run now"], "Run now works when the agent can draft. See why above.");
});

test("staff can stop the agent but not resume it, change its settings or run it", async ({ page }) => {
  await openAgents(page);
  await actAs(page, "staff");
  await expect(tid(settings(page), "settings-owner-only")).toHaveText("Only an owner can change these settings.");
  await expect(settings(page)).toContainText("Quiet hours");
  await expectGone(btn(settings(page), "Save settings"), btn(card(page), "Run now"));
  await card(page).getByLabel("Note for the team (optional)").fill("A customer asked us to pause");
  await btn(card(page), "Stop the agent").click();
  await expect(statusText(page, "Agent stopped. It drafts nothing until an owner resumes it.")).toBeVisible();
  await expectTids(card(page), {
    "followup-state": "Stopped",
    "followup-killed": /^Stopped by you on .+\. Note: A customer asked us to pause$/,
  });
  await expect(tid(card(page), "followup-blocked")).toContainText("It is stopped. Nothing is drafted until an owner resumes it.");
  await expectDisabled(card(page), ["Resume"], "Only an owner can resume the agent.");
  await expect(card(page).getByText("Only an owner can resume the agent.")).toBeVisible();
  expect((await writes(page, "agent.kill")).map((w) => [w.outcome, w.payload]))
    .toEqual([["applied", { note: "A customer asked us to pause" }]]);
  expect(await writes(page, "agent.resume")).toEqual([]);
  await actAs(page, "owner");
  await expect(tid(card(page), "followup-killed")).toHaveText(/^Stopped by a team member on /);
  await expect(btn(card(page), "Resume")).toBeEnabled();
  await btn(card(page), "Resume").click();
  await expect(statusText(page, /^Agent resumed\./)).toBeVisible();
  await expect(tid(card(page), "followup-state")).toHaveText(/^On(, waiting)?$/);
  await expect(btn(card(page), "Stop the agent")).toBeVisible();
});

test("an owner saves the settings with the revision they started from", async ({ page }) => {
  await openAgents(page);
  const form = settings(page);
  const perDay = form.getByLabel("Drafts per day, at most");
  await expect(perDay).toHaveValue("10");
  await perDay.fill("0");
  await btn(form, "Save settings").click();
  await expect(form.getByRole("alert")).toHaveText("Some settings need another look.");
  await expect(perDay).toHaveAttribute("aria-invalid", "true");
  await expect(perDay).toBeFocused();
  await expect(perDay).toHaveAccessibleDescription("A whole number from 1 to 200.");
  expect(await writes(page, "agent.settings.update")).toEqual([]);

  await perDay.fill("12");
  await form.getByLabel("Wait before following up (hours)").fill("48");
  await form.getByLabel("From").fill("22:00");
  await form.getByRole("switch", { name: "Draft follow-ups" }).click();
  await expect(form.getByRole("switch", { name: "Draft follow-ups" })).toHaveAttribute("aria-checked", "false");
  await btn(form, "Save settings").click();
  await expect(statusText(page, "Settings saved.")).toBeVisible();
  await expect(tid(card(page), "followup-state")).toHaveText("Off");
  await expect(card(page)).toContainText("nobody has answered after 48 hours");
  await expect(tid(card(page), "followup-blocked")).toContainText("It is turned off.");
  expect((await writes(page, "agent.settings.update"))[0]).toMatchObject({
    outcome: "applied",
    payload: {
      enabled: false, maxDraftsPerDay: 12, waitHours: 48,
      quietStartMinute: 1320, quietEndMinute: 480, timeZone: "America/New_York", expectedRevision: 2,
    },
  });
  await revisit(page);
  await expectValues(settings(page), { "Drafts per day, at most": "12", From: "22:00" });
});

test("a save after another owner's says so and reloads the latest settings", async ({ page }) => {
  await openAgents(page);
  const form = settings(page);
  await form.getByLabel("Wait before following up (hours)").fill("36");
  await page.evaluate(() => window.__zsDemo!.editAgentSettingsElsewhere());
  await btn(form, "Save settings").click();
  await expect(tid(form, "settings-stale")).toHaveText(
    "Someone else saved these settings while you were editing. The latest settings are loaded below. Check them and save again.",
  );
  await expectValues(form, { "Drafts per day, at most": "15", "Wait before following up (hours)": "24" });
  await form.getByLabel("Wait before following up (hours)").fill("36");
  await btn(form, "Save settings").click();
  await expect(statusText(page, "Settings saved.")).toBeVisible();
  await expectGone(tid(form, "settings-stale"));
  const saves = await writes(page, "agent.settings.update");
  expect(saves.map((w) => [w.outcome, (w.payload as { expectedRevision: number }).expectedRevision]))
    .toEqual([["rejected", 2], ["applied", 3]]);
  expect(saves[1]!.payload).toMatchObject({ maxDraftsPerDay: 15, waitHours: 36 });
});

test("Run now adds a run, and is off on a server without a model", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-10-21T19:00:00.000Z"));
  await openAgents(page);
  await expect(runs(page)).toHaveCount(3);
  const runNow = btn(card(page), "Run now");
  await expect(runNow).toHaveAccessibleDescription("Looks for unanswered requests once, now. Its drafts wait in the Inbox for approval.");
  await runNow.click();
  await expect(statusText(page, /^Run finished\./)).toBeVisible();
  await expect(runs(page)).toHaveCount(4);
  await expect(runs(page).nth(0)).toContainText("You started it");
  await page.evaluate(() => window.__zsDemo!.setFollowUpModel(false));
  await runNow.click();
  await expectDisabled(card(page), ["Run now"], "Run now works when the agent can draft. See why above.");
  await expectTids(card(page), {
    "followup-state": "Can't draft yet",
    "followup-blocked": "Why it can't draft right now: No writing service is connected yet, so it drafts nothing.",
  });
  await expectGone(card(page).getByRole("alert"));
  await expect(runs(page)).toHaveCount(4);
});

test("a double tap on Stop the agent stops it once, with one toast", async ({ page }) => {
  await openAgents(page);
  await btn(card(page), "Stop the agent").dblclick();
  await expect(tid(card(page), "followup-state")).toHaveText("Stopped");
  await expect(tid(card(page), "followup-blocked")).toBeFocused();
  await expect(tid(page, "toast").filter({ hasText: "Agent stopped." })).toHaveCount(1);
  expect((await writes(page, "agent.kill")).map((w) => w.outcome)).toEqual(["applied"]);
  await btn(card(page), "Resume").dblclick();
  await expect(btn(card(page), "Stop the agent")).toBeVisible();
  await expect(tid(page, "toast").filter({ hasText: "Agent resumed." })).toHaveCount(1);
  expect((await writes(page, "agent.resume")).map((w) => w.outcome)).toEqual(["applied"]);
});

test("turned off, Run now waits but Stop still latches, so turning it on needs a Resume", async ({ page }, info) => {
  await openAgents(page);
  const form = settings(page);
  const enabled = form.getByRole("switch", { name: "Draft follow-ups" });
  await enabled.click();
  await btn(form, "Save settings").click();
  await expect(tid(card(page), "followup-state")).toHaveText("Off");
  await expect(btn(card(page), "Run now")).toBeDisabled();
  await btn(card(page), "Go to the Draft follow-ups switch").click();
  await expect(enabled).toBeFocused();
  await shot(page, "25-agents-off", info.project.name);
  await btn(card(page), "Stop the agent").click();
  await expect(btn(card(page), "Resume")).toBeVisible();
  await enabled.click();
  await btn(form, "Save settings").click();
  await expect(tid(card(page), "followup-state")).toHaveText("Stopped");
  await expect(btn(card(page), "Resume")).toBeVisible();
});

test("Run now drafts a follow-up that waits in the Inbox under the agent's name", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-10-21T19:00:00.000Z"));
  await openAgents(page);
  await expectTids(card(page), { "followup-state": "On", "followup-blocked": "It can draft now." });
  await btn(card(page), "Run now").click();
  await expect(statusText(page, "Run finished. Drafted 1 follow-up, skipped 0.")).toBeVisible();
  await expect(runs(page)).toHaveCount(4);
  const run = runs(page).nth(0);
  await expect(run).toContainText("Drafted 1 follow-up, skipped 0.");
  await btn(run, /^Show details/).click();
  await lnk(run.locator("[data-outcome=drafted]"), "Linnea Castellanos").click();
  await expect(page).toHaveURL(/\/inbox\/c_[0-9a-f-]{36}$/);
  const draft = page.locator("[data-entry=reply][data-status=draft]");
  await expectTids(draft, { "agent-draft": "Follow-up agent", "reply-status": "Draft" });
  await expectTexts(draft, ["Following up on your visit request", "Drafted by the follow-up agent"]);
  await expect(btn(draft, "Approve and queue")).toBeVisible();
  expect((await writes(page)).map((w) => w.operation)).toEqual(["agent.run.start"]);
});

test("an owner saves last month's invoices, sees the steps and files, and stops website tasks", async ({ page }) => {
  await openAgents(page);
  const tasks = region(page, "Website tasks");
  await expect(tid(tasks, "browser-state")).toHaveText("Ready");
  await expectTexts(tasks, ["It only reads", "No runs yet"]);
  await btn(tasks, "Save invoices now").click();
  await expect(statusText(page, "Run started. Watch its steps below.")).toBeVisible();
  const dl = tasks.getByRole("list", { name: "Website downloads" }).locator(":scope > li");
  await expect(dl).toHaveCount(1);
  await expect(dl.first()).toContainText("Done");
  await expect(tid(dl.first(), "browser-run-counts")).toContainText("5 steps, 2 files");
  await btn(dl.first(), "Show the steps and files").click();
  await expect(tid(tasks, "browser-step")).toHaveCount(5);
  await expect(tid(tasks, "browser-file")).toHaveCount(2);
  await expect(tid(tasks, "browser-usage")).toContainText("Today: 1 run of 5");
  await btn(tasks, "Stop website tasks").click();
  await expectTids(tasks, { "browser-state": "Stopped", "browser-blocked": "Website tasks are stopped. An owner can resume them." });
  await expect(btn(tasks, "Save invoices now")).toBeDisabled();
  await btn(tasks, "Resume website tasks").click();
  await expect(tid(tasks, "browser-state")).toHaveText("Ready");
});
