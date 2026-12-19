import { expect, test } from "@playwright/test";
import { dlg, expectIdle, expectUnobscured, openAccountItem } from "./helpers";

test.describe("sheets", () => {
  for (const [name, path, btn, dialogName] of [
    ["add customer", "/customers", "Add customer", "Add a customer"],
    ["booking", "/calendar", "Book appointment", "Book an appointment"],
    ["site editor", "/site", "Edit site", "Edit site"],
  ] as const) {
    test(`returns focus to the opener after Escape: ${name}`, async ({ page }) => {
      await page.goto(path);
      const opener = page.getByRole("button", { name: btn });
      await opener.click();
      const dialog = dlg(page, dialogName);
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();
    });
  }
});

test("keeps Manage billing clear of the bottom tabs", async ({ page }) => {
  await page.goto("/");
  await openAccountItem(page, "Plan");
  const manage = page.getByRole("button", { name: "Manage billing" });
  await manage.scrollIntoViewIfNeeded();
  await expectUnobscured(manage, "Manage billing");
});

for (const path of [
  "/", "/inbox", "/calendar", "/customers", "/site", "/agents",
  "/account/settings", "/account/connections", "/account/plan",
]) {
  test(`keeps the last control clear of the bottom tabs when scrolled to: ${path}`, async ({ page }) => {
    await page.goto(path);
    await expectIdle(page);
    const last = page.locator("main").locator("a[href], button, input, select, textarea").filter({ visible: true }).last();
    await last.evaluate((el) => el.scrollIntoView({ block: "end" }));
    await expectUnobscured(last, path);
  });
}
