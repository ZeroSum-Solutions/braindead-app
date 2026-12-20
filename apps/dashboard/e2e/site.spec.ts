import { expect, test, type Page } from "@playwright/test";
import {
  btn, clickBtn, dlg, expectDisabled, expectGone, expectHidden, expectInvalid, expectStatus, expectTexts, expectTids,
  expectVisible, fillAndClick, fillLabels, navTo, openPage, shot, statusText, tid,
} from "./helpers";

const releases = (p: Page) => tid(p, "site-release");
const summary = (p: Page) => tid(p, "site-live-summary");
const openSite = async (p: Page) => { await openPage(p, "/site", "Site"); await expect(summary(p)).toHaveText(/^Version 2 is live\./); };
const openEditor = async (p: Page) => { await openSite(p); await clickBtn(p, "Edit site"); return dlg(p, "Edit site"); };
const makeLive = async (p: Page, v: number, dbl = false) => {
  await clickBtn(p, `Make live version ${v}`);
  const b = btn(dlg(p, `Make version ${v} live?`), `Make version ${v} live`);
  await (dbl ? b.dblclick() : b.click());
};
const edgeState = (p: Page, v: number) => expectTids(p, {
  "site-badge": "Updating", "site-live-summary": `Your site still shows the previous version. Version ${v} is on its way.`,
});
async function losePublish(p: Page, tagline: string) {
  const editor = await openEditor(p);
  await p.evaluate(() => window.__zsDemo!.loseNextSiteAnswer());
  await fillAndClick(editor, { Tagline: tagline }, "Publish");
  await expect(editor.getByRole("alert")).toBeVisible();
  await clickBtn(editor, "Cancel");
  return editor;
}

test("edits, previews and publishes the site, then rolls back to an earlier version", async ({ page }, info) => {
  await openSite(page);
  await expect(page.getByText("haldenrowe.example", { exact: true })).toBeVisible();
  await expect(releases(page)).toHaveCount(2);
  await shot(page, "21-site", info.project.name);

  await clickBtn(page, "Edit site");
  const editor = dlg(page, "Edit site");
  await expect(editor.getByLabel("Site title")).toHaveValue("Halden & Rowe");
  await fillAndClick(editor, { Tagline: "Rings and repairs on Hudson Street" }, "Add section");
  await expect(tid(editor, "disabled-reason")).toHaveText("Each section needs a heading and some text.");
  await expect(btn(editor, "Publish")).toBeDisabled();
  await fillLabels(editor.getByRole("group", { name: "Section 4" }), {
    Heading: "Visit", Text: "Open Tuesday to Saturday, <10am> to 6pm.",
  });
  await clickBtn(editor, "Preview");
  const frame = page.frameLocator('[data-testid="site-preview"]');
  await expect(frame.getByRole("heading", { level: 1, name: "Halden & Rowe" })).toBeVisible();
  await expectTexts(frame.locator("body"), ["Rings and repairs on Hudson Street", "Open Tuesday to Saturday, <10am> to 6pm."]);
  await expect(tid(page, "site-preview")).toHaveAttribute("sandbox", "");
  await expect(releases(page)).toHaveCount(2);
  await shot(page, "22-site-preview", info.project.name);

  await clickBtn(editor, "Publish");
  await expectHidden(editor);
  await expectStatus(page, "Published. Your site is live.");
  await expect(releases(page)).toHaveCount(3);
  await expectTexts(releases(page).first(), ["Version 3", "Live"]);
  await expect(summary(page)).toHaveText(/^Version 3 is live\./);

  await makeLive(page, 1);
  await expectStatus(page, "Version 1 is live again.");
  await expect(summary(page)).toHaveText(/^Version 1 is live\./);
  await expect(releases(page)).toHaveCount(3);
  await expect(releases(page).last()).toContainText("Live");
  await clickBtn(page, "Edit site");
  await expect(editor.getByLabel("Tagline")).toHaveValue("Fine jewelry from our Hudson Street workshop");
  await shot(page, "23-site-rolled-back", info.project.name);
});

test("refuses a rollback when another version went live since the page loaded", async ({ page }) => {
  await openSite(page);
  await page.evaluate(() => window.__zsDemo!.rollBackElsewhere());
  await makeLive(page, 1);
  await expectVisible(
    statusText(page, "Another version went live since you opened this page. History is up to date now."), btn(page, "Make live version 2"),
  );
  await expect(summary(page)).toHaveText(/^Version 1 is live\./);
});

test("says when the site has not caught up yet, and updates it on request", async ({ page }) => {
  const editor = await openEditor(page);
  await page.evaluate(() => window.__zsDemo!.setSiteEdgeDown(true));
  await fillAndClick(editor, { Tagline: "Closed for inventory this Monday" }, "Publish");
  const behind = page.getByText("Saved, but your site still shows the previous version.");
  await expectVisible(statusText(page, "Published. Your site will show it in a moment."), behind);
  await edgeState(page, 3);
  await expect(releases(page).first()).toContainText("Current");
  await expect(releases(page).first()).not.toContainText("Live");
  await navTo(page, "Customers");
  await navTo(page, "Site");
  await expect(behind).toBeVisible();
  await clickBtn(page, "Update the site now");
  await expect(tid(page, "site-edge-checked")).toHaveText("Checked again just now. Try again in a moment.");
  await expect(behind).toBeVisible();
  await expectGone(tid(page, "toast"));
  await page.evaluate(() => window.__zsDemo!.setSiteEdgeDown(false));
  await clickBtn(page, "Update the site now");
  await expectHidden(behind);
  await expectStatus(page, "Your site shows the live version now.");
  await expectTids(page, { "site-badge": "Live", "site-live-summary": /^Version 3 is live\./ });
  await expect(releases(page).first()).toContainText("Live");
  await expect(tid(page, "toast")).toHaveCount(1);
});

test("refuses a publish when another version went live while the editor was open", async ({ page }) => {
  const editor = await openEditor(page);
  await editor.getByLabel("Tagline").fill("Engagement rings by appointment");
  await page.evaluate(() => window.__zsDemo!.rollBackElsewhere());
  await clickBtn(editor, "Publish");
  await expect(editor.getByRole("alert").filter({ hasText: /^Another version went live while you were editing/ })).toBeInViewport();
  await expect(btn(editor, "Publish")).toBeDisabled();
  await expect(editor.getByLabel("Tagline")).toHaveValue("Engagement rings by appointment");
  await expect(summary(page)).toHaveText(/^Version 1 is live\./);
  await expect(releases(page)).toHaveCount(2);
});

test("a late publish answer does not close the editor opened after it", async ({ page }) => {
  const editor = await openEditor(page);
  await page.evaluate(() => window.__zsDemo!.delayNextSiteWrite(1_500));
  await fillAndClick(editor, { Tagline: "First draft" }, "Publish");
  await page.keyboard.press("Escape");
  await expectHidden(editor);
  await clickBtn(page, "Edit site");
  await expect(tid(editor, "site-resume")).toContainText("still on its way");
  await expect(btn(editor, "Publish")).toBeDisabled();
  await editor.getByLabel("Tagline").fill("Second draft, still typing");
  await expect(releases(page)).toHaveCount(3);
  await expect(summary(page)).toHaveText(/^Version 3 is live\./);
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel("Tagline")).toHaveValue("Second draft, still typing");
  await expectGone(statusText(page, "Published. Your site is live."));
});

test("a publish retried after a lost answer replays instead of adding a second version", async ({ page }) => {
  await page.clock.install();
  const editor = await losePublish(page, "Open late on Thursdays");
  await page.clock.fastForward(60_000);
  await navTo(page, "Customers");
  await navTo(page, "Site");
  await expectTids(page, { "site-badge": "Not confirmed", "site-live-summary": /^Version 3 is live\./ });
  await expect(summary(page)).toContainText("Your last publish got no answer. Open Edit site to finish it.");
  await clickBtn(page, "Edit site");
  await expect(tid(editor, "site-resume")).toBeVisible();
  await expect(editor.getByLabel("Tagline")).toHaveValue("Open late on Thursdays");
  await clickBtn(editor, "Publish");
  await expectStatus(page, "Published. Your site is live.");
  await expect(releases(page)).toHaveCount(3);
  await expect(summary(page)).toHaveText(/^Version 3 is live\./);
  await clickBtn(page, "Edit site");
  await expectGone(tid(editor, "site-resume"));
});

test("refuses a second publish while the first has no answer", async ({ page }) => {
  const editor = await losePublish(page, "Draft A");
  await clickBtn(page, "Edit site");
  await expect(tid(editor, "site-resume")).toBeVisible();
  await expect(editor.getByLabel("Tagline")).toHaveValue("Draft A");
  await editor.getByLabel("Tagline").fill("Draft B");
  await expect(btn(editor, "Publish")).toBeDisabled();
  await expect(editor.getByText("This changes the publish that got no answer.")).toBeVisible();
  await fillAndClick(editor, { Tagline: "Draft A" }, "Publish");
  await expectStatus(page, "Published. Your site is live.");
  await expect(releases(page)).toHaveCount(3);
  await clickBtn(page, "Edit site");
  await expectGone(tid(editor, "site-resume"));
  await editor.getByLabel("Tagline").fill("Draft B");
  await expect(btn(editor, "Publish")).toBeEnabled();
});

test("checks the site again when another owner makes a version live", async ({ page }) => {
  await page.clock.install();
  await openSite(page);
  const behind = page.getByText("Saved, but your site still shows the previous version.");
  await expect(btn(page, "Edit site")).toBeEnabled();
  await expectGone(behind);
  await page.evaluate(() => { window.__zsDemo!.setSiteEdgeDown(true); window.__zsDemo!.rollBackElsewhere(); });
  await navTo(page, "Customers");
  await page.clock.fastForward(60_000);
  await navTo(page, "Site");
  await edgeState(page, 1);
  await expectTexts(releases(page).last(), ["Version 1", "Current"]);
  await expect(releases(page).last()).not.toContainText("Live");
  await expect(behind).toBeVisible();
});

test("explains when a page holds more text than one request can carry", async ({ page }) => {
  const editor = await openEditor(page);
  await editor.getByRole("group", { name: "Section 1" }).getByLabel("Text").fill("鋳".repeat(2000));
  for (let i = 0; i < 11; i += 1) {
    await clickBtn(editor, "Add section");
    await fillLabels(editor.getByRole("group", { name: `Section ${i + 4}` }), { Heading: "Workshop", Text: "鋳".repeat(2000) });
  }
  await expect(editor.getByText(/^This page holds more text than one publish can carry\./)).toBeVisible();
  await expectDisabled(editor, ["Publish", "Preview"]);
});

test("a double click on Make version 1 live sends once and toasts once (U3-4)", async ({ page }) => {
  await openSite(page);
  await makeLive(page, 1, true);
  await expectStatus(page, "Version 1 is live again.");
  await expect(tid(page, "toast").filter({ hasText: "Version 1 is live again." })).toHaveCount(1);
  await expect(releases(page)).toHaveCount(2);
});

test("a pasted title past the limit stays whole and says what to shorten (U3-10)", async ({ page }) => {
  const editor = await openEditor(page);
  const title = editor.getByLabel("Site title");
  await title.fill("T".repeat(150));
  await expect(title).toHaveValue("T".repeat(150));
  await expectInvalid(title);
  await expect(tid(editor, "disabled-reason")).toHaveText("Shorten the site title to 120 characters.");
  await expect(btn(editor, "Publish")).toBeDisabled();
});

test("the preview takes focus to the way back, and back to editing focuses the title (U3-11)", async ({ page }) => {
  const editor = await openEditor(page);
  await clickBtn(editor, "Preview");
  await expectVisible(tid(editor, "site-preview"), editor.getByText("This is a preview. Nothing changes on your site until you publish."));
  await expect(btn(editor, "Back to editing")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor.getByLabel("Site title")).toBeFocused();
});

test("the editor's actions stay in view while a long form scrolls (U3 A-7)", async ({ page }) => {
  const editor = await openEditor(page);
  for (let i = 0; i < 4; i += 1) await clickBtn(editor, "Add section");
  await editor.getByLabel("Site title").focus();
  for (const t of [tid(editor, "disabled-reason"), btn(editor, "Preview"), btn(editor, "Publish")]) await expect(t).toBeInViewport();
});
