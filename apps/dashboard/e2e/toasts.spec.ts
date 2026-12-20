import { expect, test } from "@playwright/test";
import { btn, clickBtn, dlg, expectGone, navTo, openAddCustomer, publishTagline, tid } from "./helpers";

test("a toast stays on its page: moving to another page clears it at once", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "Open late on Fridays");
  await expect(tid(page, "toast").filter({ hasText: "Published. Your site is live." })).toBeVisible();
  await navTo(page, "Customers");
  await expectGone(tid(page, "toast"));
});

test("a toast raised for the next page follows the owner there, once", async ({ page }) => {
  await page.goto("/customers");
  await clickBtn(await openAddCustomer(page, "Ines Varga", "ines.varga@example.com"), "Save customer");
  await expect(page).toHaveURL(/\/customers\/[^/?]+$/);
  await expect(tid(page, "toast").filter({ hasText: "Added Ines Varga." })).toBeVisible();
  await navTo(page, "Site");
  await expectGone(tid(page, "toast"));
});

test("opening a sheet clears page toasts, so none sits over its actions", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "Open late on Fridays");
  await expect(tid(page, "toast")).toHaveCount(1);
  await clickBtn(page, "Edit site");
  await expect(btn(dlg(page, "Edit site"), "Publish")).toBeVisible();
  await expectGone(tid(page, "toast"));
});

test("one site answer at a time: a newer one replaces the last", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "First");
  await publishTagline(page, "Second");
  await expect(tid(page, "toast")).toHaveCount(1);
  await clickBtn(page, "Make live version 1");
  await clickBtn(dlg(page, "Make version 1 live?"), "Make version 1 live");
  await expect(tid(page, "toast")).toHaveCount(1);
  await expect(tid(page, "toast")).toHaveText(/Version 1 is live again\./);
});
