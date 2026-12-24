import { expect, test } from "@playwright/test";
import { btn, dlg, expectHidden, expectIdle, expectUnobscured, openAccountItem, openAccountMenu } from "./helpers";

test.describe("sheets", () => {
  for (const [name, path, trigger, dialogName] of [
    ["add customer", "/customers", "Add customer", "Add a customer"],
    ["booking", "/calendar", "Book appointment", "Book an appointment"],
    ["site editor", "/site", "Edit site", "Edit site"],
  ] as const) {
    test(`returns focus to the opener after Escape: ${name}`, async ({ page }) => {
      await page.goto(path);
      const opener = btn(page, trigger);
      await opener.click();
      const dialog = dlg(page, dialogName);
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expectHidden(dialog);
      await expect(opener).toBeFocused();
    });
  }
});

test("scrolls the account menu on a phone on its side", async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 320 });
  await page.goto("/");
  await openAccountMenu(page);
  // It slides in, so wait until it stands still inside the screen.
  const edges = async () => { const b = (await page.getByRole("menu").boundingBox())!; return b.y >= 0 && b.y + b.height <= 312; };
  await expect.poll(edges).toBe(true);
  const last = page.getByRole("menuitem", { name: "Sign out" });
  await last.scrollIntoViewIfNeeded();
  await expectUnobscured(last, "Sign out");
});

test("keeps Manage billing clear of the bottom tabs", async ({ page }) => {
  await page.goto("/");
  await openAccountItem(page, "Plan");
  const manage = btn(page, "Manage billing");
  await manage.scrollIntoViewIfNeeded();
  await expectUnobscured(manage, "Manage billing");
});

for (const path of [
  "/", "/inbox", "/calendar", "/customers", "/site", "/agents", "/account/settings", "/account/connections", "/account/plan", "/account/export",
]) {
  test(`keeps the last control clear of the bottom tabs when scrolled to: ${path}`, async ({ page }) => {
    await page.goto(path);
    await expectIdle(page);
    const last = page.locator("main").locator("a[href], button, input, select, textarea").filter({ visible: true }).last();
    await last.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await expectUnobscured(last, path);
  });
}
