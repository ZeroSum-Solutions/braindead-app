import { dlg, expectIdle, openPage, shot, statusText, tid } from "../helpers";
import { expect, test } from "./fixtures";
import { LIVE_PREFIX } from "./helpers";

// Site history is append-only, so each run builds on versions left by the previous one.
test("creates the website, previews and publishes two versions, then brings the first back", async ({ page }, info) => {
  await openPage(page, "/site", "Site");
  const create = page.getByRole("button", { name: "Create website" });
  const edit = page.getByRole("button", { name: "Edit site" });
  await expect(create.or(edit)).toBeVisible();
  if (await create.isVisible()) { await page.getByLabel("Website name").fill("Halden & Rowe"); await create.click(); }
  await expect(edit).toBeEnabled();
  await expectIdle(page);
  const releases = tid(page, "site-release");
  await expect(page.getByText("Each time you publish").or(releases.first())).toBeVisible();
  const rows = await releases.count();
  const before = rows === 0 ? 0 : Number((await releases.first().getByText(/^Version \d+$/).textContent())!.slice("Version ".length));
  const summary = tid(page, "site-live-summary");

  const publish = async (tagline: string) => {
    await edit.click();
    const editor = dlg(page, "Edit site");
    await editor.getByLabel("Site title").fill("Halden & Rowe");
    await editor.getByLabel("Tagline").fill(tagline);
    await editor.getByRole("button", { name: "Preview" }).click();
    await expect(page.frameLocator('[data-testid="site-preview"]').getByText(tagline)).toBeVisible();
    await editor.getByRole("button", { name: "Publish" }).click();
    await expect(statusText(page, "Published. Your site is live.").last()).toBeVisible();
    await expect(editor).toBeHidden();
  };

  const first = `Fittings by appointment (${info.project.name} ${Date.now()})`;
  await publish(first);
  await expect(summary).toHaveText(new RegExp(`^Version ${before + 1} is live\\.`));
  await publish("Rings and repairs on Hudson Street");
  await expect(summary).toHaveText(new RegExp(`^Version ${before + 2} is live\\.`));
  await expect(releases).toHaveCount(Math.min(rows + 2, 100));
  await expect(releases.first()).toContainText(`Version ${before + 2}`);
  await shot(page, "21-site", info.project.name, LIVE_PREFIX);

  await page.getByRole("button", { name: `Make live version ${before + 1}` }).click();
  await dlg(page, `Make version ${before + 1} live?`).getByRole("button", { name: `Make version ${before + 1} live` }).click();
  await expect(statusText(page, `Version ${before + 1} is live again.`)).toBeVisible();
  await expect(summary).toHaveText(new RegExp(`^Version ${before + 1} is live\\.`));
  await page.reload();
  await expect(summary).toHaveText(new RegExp(`^Version ${before + 1} is live\\.`));
  await edit.click();
  await expect(dlg(page, "Edit site").getByLabel("Tagline")).toHaveValue(first);
});
