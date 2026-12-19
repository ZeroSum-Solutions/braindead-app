import { expect, test } from "@playwright/test";
import { expectNoOverflow, h1, openAccountItem } from "./helpers";

// Backlog B05: Activity under account menu; approval cards open their receipt.
test("lists actions under the account menu and opens an approval's receipt", async ({ page }, info) => {
  await page.goto("/");
  await openAccountItem(page, "Activity");
  await expect(page.getByRole("list", { name: "Actions" }).getByRole("link").first()).toBeVisible();
  await expectNoOverflow(page);
  if (process.env.ZS_SHOT_DIR) {
    await page.screenshot({ path: `${process.env.ZS_SHOT_DIR}/activity-${info.project.name}.png`, fullPage: true });
  }
  const card = page.locator("a[data-approval-card]").first();
  await expect(card).toContainText("Receipt");
  await card.click();
  await expect(h1(page, "Receipt")).toBeVisible();
  await expect(page.locator("dl[data-receipt]")).toContainText("Approved");
  await expectNoOverflow(page);
  if (process.env.ZS_SHOT_DIR) {
    await page.screenshot({ path: `${process.env.ZS_SHOT_DIR}/receipt-${info.project.name}.png`, fullPage: true });
  }
});
