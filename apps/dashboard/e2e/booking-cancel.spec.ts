import { expect, test, type Page } from "@playwright/test";
import {
  btn, clickBtn, dlg, expectDialogInset, expectGone, openCalendar, pickCustomer, region, submitDlg, sw, viewportShot, writes,
} from "./helpers";

const MONDAY_MORNING = new Date("2026-10-26T12:00:00.000Z");
const CUSTOMER = "Ines Achterberg";

async function bookAndOpenCancel(page: Page, customer: string | null) {
  await openCalendar(page, { calendar: "Repair intake", clock: MONDAY_MORNING });
  await clickBtn(region(page, "Open times"), "Book 10:00 AM");
  const sheet = dlg(page, "Book an appointment");
  if (customer) { await pickCustomer(sheet, customer); await submitDlg(page, sheet, `Book 10:00 AM for ${customer}`); }
  else await submitDlg(page, sheet, "Book 10:00 AM");
  const row = region(page, "Booked").getByRole("listitem").filter({ hasText: customer ?? "No customer linked" });
  await expect(row).toHaveCount(1);
  if (customer) await expectGone(btn(region(page, "Open times"), "Book 10:00 AM"));
  await clickBtn(row, "Cancel booking at 10:00 AM");
  const dialog = dlg(page, "Cancel this booking?");
  await expect(dialog).toBeVisible();
  return { row, dialog };
}

test("cancels a booking for a customer, emails them, and opens the time again", async ({ page }, info) => {
  const { dialog } = await bookAndOpenCancel(page, CUSTOMER);
  await expect(dialog).toContainText(CUSTOMER);
  await expect(sw(dialog, new RegExp(`Email ${CUSTOMER}`))).toBeChecked();
  await dialog.getByLabel("Reason (your team sees it, the customer does not)").fill("Shop closed for the day");
  await expectDialogInset(page);
  await viewportShot(page, "booking-cancel-sheet", info.project.name);
  await submitDlg(page, dialog, "Cancel booking", /^Cancelled .*\. An email to .* is queued\.$/);
  await expectGone(region(page, "Booked").getByRole("listitem").filter({ hasText: CUSTOMER }));
  await expect(btn(region(page, "Open times"), "Book 10:00 AM")).toBeVisible();
  expect((await writes(page, "booking.cancel")).map((w) => [w.outcome, w.payload]))
    .toEqual([["applied", { bookingId: expect.any(String), reason: "Shop closed for the day", notifyCustomer: true }]]);
});

for (const c of [
  { name: "cancels without telling the customer when the switch is off",
    customer: CUSTOMER, toggle: true, toast: /No email was sent\.$/, notify: false },
  { name: "cancelling a booking with no customer sends the default and the server answers no customer",
    customer: null, toggle: false, toast: null, notify: true },
] as const) {
  test(c.name, async ({ page }) => {
    const { row, dialog } = await bookAndOpenCancel(page, c.customer);
    if (c.toggle) await sw(dialog, new RegExp(`Email ${c.customer}`)).click();
    await submitDlg(page, dialog, "Cancel booking", c.toast ?? undefined);
    if (!c.toast) await expectGone(row);
    expect((await writes(page, "booking.cancel")).map((w) => w.payload))
      .toEqual([{ bookingId: expect.any(String), reason: null, notifyCustomer: c.notify }]);
  });
}

test("a booking with no customer says no email will be sent, and Keep booking changes nothing", async ({ page }) => {
  const { row, dialog } = await bookAndOpenCancel(page, null);
  await expect(dialog).toContainText("no email will be sent");
  await expectGone(dialog.getByRole("switch"));
  await submitDlg(page, dialog, "Keep booking");
  await expect(row).toHaveCount(1);
  expect(await writes(page, "booking.cancel")).toEqual([]);
});
