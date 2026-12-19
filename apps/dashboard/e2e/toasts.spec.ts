import { expect, test } from "@playwright/test";
import { dlg, navTo, openAddCustomer, publishTagline, tid } from "./helpers";

// U3 V-1, V-2, UV-2, U3-13, A-5: toast lifecycle across navigation and sheets.
test("a toast stays on its page: moving to another page clears it at once", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "Open late on Fridays");
  await expect(tid(page, "toast").filter({ hasText: "Published. Your site is live." })).toBeVisible();
  await navTo(page, "Customers");
  await expect(tid(page, "toast")).toHaveCount(0);
});

test("a toast raised for the next page follows the owner there, once", async ({ page }) => {
  await page.goto("/customers");
  const dialog = await openAddCustomer(page, "Ines Varga", "ines.varga@example.com");
  await dialog.getByRole("button", { name: "Save customer" }).click();
  await expect(page).toHaveURL(/\/customers\/[^/?]+$/);
  await expect(tid(page, "toast").filter({ hasText: "Added Ines Varga." })).toBeVisible();
  await navTo(page, "Site");
  await expect(tid(page, "toast")).toHaveCount(0);
});

test("opening a sheet clears page toasts, so none sits over its actions", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "Open late on Fridays");
  await expect(tid(page, "toast")).toHaveCount(1);
  await page.getByRole("button", { name: "Edit site" }).click();
  await expect(dlg(page, "Edit site").getByRole("button", { name: "Publish" })).toBeVisible();
  await expect(tid(page, "toast")).toHaveCount(0);
});

test("one site answer at a time: a newer one replaces the last", async ({ page }) => {
  await page.goto("/site");
  await publishTagline(page, "First");
  await publishTagline(page, "Second");
  await expect(tid(page, "toast")).toHaveCount(1);
  await page.getByRole("button", { name: "Make live version 1" }).click();
  await dlg(page, "Make version 1 live?").getByRole("button", { name: "Make version 1 live" }).click();
  await expect(tid(page, "toast")).toHaveCount(1);
  await expect(tid(page, "toast")).toHaveText(/Version 1 is live again\./);
});
