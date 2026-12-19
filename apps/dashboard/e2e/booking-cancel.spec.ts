import { expect, test, type Page } from "@playwright/test";
import { dlg, expectDialogInset, openCalendar, pickCustomer, region, statusText, viewportShot, writes } from "./helpers";

// booking.md B-29..B-35 on the demo adapter.
const MONDAY_MORNING = new Date("2026-10-26T12:00:00.000Z");
const CUSTOMER = "Ines Achterberg";

async function bookAndOpenCancel(page: Page, customer: string | null) {
  await openCalendar(page, { calendar: "Repair intake", clock: MONDAY_MORNING });
  await region(page, "Open times").getByRole("button", { name: "Book 10:00 AM" }).click();
  const sheet = dlg(page, "Book an appointment");
  if (customer) {
    await pickCustomer(sheet, customer);
    await sheet.getByRole("button", { name: `Book 10:00 AM for ${customer}` }).click();
  } else {
    await sheet.getByRole("button", { name: "Book 10:00 AM" }).click();
  }
  await expect(sheet).toBeHidden();
  const row = region(page, "Booked").getByRole("listitem").filter({ hasText: customer ?? "No customer linked" });
  await expect(row).toHaveCount(1);
  if (customer) await expect(region(page, "Open times").getByRole("button", { name: "Book 10:00 AM" })).toHaveCount(0);
  await row.getByRole("button", { name: "Cancel booking at 10:00 AM" }).click();
  const dialog = dlg(page, "Cancel this booking?");
  await expect(dialog).toBeVisible();
  return { row, dialog };
}

test("cancels a booking for a customer, emails them, and opens the time again", async ({ page }, info) => {
  const { dialog } = await bookAndOpenCancel(page, CUSTOMER);
  await expect(dialog).toContainText(CUSTOMER);
  await expect(dialog.getByRole("switch", { name: new RegExp(`Email ${CUSTOMER}`) })).toBeChecked();
  await dialog.getByLabel("Reason (your team sees it, the customer does not)").fill("Shop closed for the day");
  await expectDialogInset(page);
  await viewportShot(page, "booking-cancel-sheet", info.project.name);
  await dialog.getByRole("button", { name: "Cancel booking" }).click();
  await expect(dialog).toBeHidden();
  await expect(statusText(page, /^Cancelled .*\. An email to .* is queued\.$/)).toBeVisible();
  await expect(region(page, "Booked").getByRole("listitem").filter({ hasText: CUSTOMER })).toHaveCount(0);
  await expect(region(page, "Open times").getByRole("button", { name: "Book 10:00 AM" })).toBeVisible();
  expect((await writes(page, "booking.cancel")).map((w) => [w.outcome, w.payload])).toEqual([
    ["applied", { bookingId: expect.any(String), reason: "Shop closed for the day", notifyCustomer: true }],
  ]);
});

for (const c of [
  { name: "cancels without telling the customer when the switch is off",
    customer: CUSTOMER, toggle: true, toast: /No email was sent\.$/, notify: false },
  { name: "cancelling a booking with no customer sends the default and the server answers no customer",
    customer: null, toggle: false, toast: null, notify: true },
] as const) {
  test(c.name, async ({ page }) => {
    const { row, dialog } = await bookAndOpenCancel(page, c.customer);
    if (c.toggle) await dialog.getByRole("switch", { name: new RegExp(`Email ${c.customer}`) }).click();
    await dialog.getByRole("button", { name: "Cancel booking" }).click();
    await expect(dialog).toBeHidden();
    if (c.toast) await expect(statusText(page, c.toast)).toBeVisible();
    else await expect(row).toHaveCount(0);
    expect((await writes(page, "booking.cancel")).map((w) => w.payload))
      .toEqual([{ bookingId: expect.any(String), reason: null, notifyCustomer: c.notify }]);
  });
}

test("a booking with no customer says no email will be sent, and Keep booking changes nothing", async ({ page }) => {
  const { row, dialog } = await bookAndOpenCancel(page, null);
  await expect(dialog).toContainText("no email will be sent");
  await expect(dialog.getByRole("switch")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Keep booking" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(1);
  expect(await writes(page, "booking.cancel")).toEqual([]);
});
