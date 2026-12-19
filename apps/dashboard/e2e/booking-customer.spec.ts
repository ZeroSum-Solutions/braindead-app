import { expect, test } from "@playwright/test";
import {
  dlg, expectDialogInset, h1, navTo, openCalendar, pickCustomer, region, statusText, tid, viewportShot, writes,
} from "./helpers";

// booking-customer.md BC-8, BC-9 on the demo adapter.
const MONDAY_MORNING = new Date("2026-10-26T12:00:00.000Z");
const CUSTOMER = "Ines Achterberg";
const OTHER = "Colm Brennan";

async function bookRepairTenAm(page: import("@playwright/test").Page, customer = CUSTOMER) {
  await openCalendar(page, { calendar: "Repair intake", clock: MONDAY_MORNING });
  const firstOpen = region(page, "Open times").getByRole("button", { name: /^Book / }).first();
  await expect(firstOpen).toHaveAccessibleName("Book 10:00 AM");
  await firstOpen.click();
  const dialog = dlg(page, "Book an appointment");
  await expect(dialog).toBeVisible();
  await pickCustomer(dialog, customer);
  return dialog;
}

test("books for a customer in one step and shows the name on the calendar, Home and the customer's page", async ({ page }, info) => {
  const dialog = await bookRepairTenAm(page);
  await expect(tid(dialog, "picked-customer")).toContainText(CUSTOMER);
  await expectDialogInset(page);
  await viewportShot(page, "booking-customer-sheet", info.project.name);
  await dialog.getByRole("button", { name: `Book 10:00 AM for ${CUSTOMER}` }).click();
  await expect(dialog).toBeHidden();
  await expect(statusText(page, /^Booked .* for Ines Achterberg\.$/)).toBeVisible();

  const row = region(page, "Booked").getByRole("listitem").filter({ hasText: CUSTOMER });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("10:00 AM");
  // B-17: booking.create carries no customer; link is a separate revision-0 write.
  expect((await writes(page, "booking.create")).map((w) => w.payload)).toEqual([
    { resourceId: expect.any(String), startsAt: expect.any(String) },
  ]);
  expect((await writes(page, "booking.contact.link")).map((w) => [w.outcome, (w.payload as { expectedRevision: number }).expectedRevision]))
    .toEqual([["applied", 0]]);

  await navTo(page, "Home", "This week");
  await expect(region(page, "Next appointments")).toContainText(CUSTOMER);
  await navTo(page, "Customers");
  await page.getByLabel("Search customers").fill("Ines");
  await page.getByRole("link", { name: new RegExp(CUSTOMER) }).click();
  await expect(h1(page, CUSTOMER)).toBeVisible();
  const appts = region(page, "Appointments");
  await expect(appts).toContainText("10:00 AM");
  await expect(appts).not.toContainText("No appointments yet");
});

test("changes and removes the customer from the booking, and the lists follow", async ({ page }) => {
  const sheet = await bookRepairTenAm(page);
  await sheet.getByRole("button", { name: /^Book 10:00 AM for / }).click();
  await expect(sheet).toBeHidden();
  const booked = region(page, "Booked");
  const row = booked.getByRole("listitem").filter({ hasText: CUSTOMER });
  await expect(row).toHaveCount(1);

  await row.getByRole("button", { name: "Change customer" }).click();
  const detail = dlg(page, "Customer for this booking");
  await expect(tid(detail, "booking-customer")).toContainText(CUSTOMER);
  await detail.getByRole("button", { name: "Change" }).click();
  await pickCustomer(detail, OTHER);
  await expect(detail).toBeHidden();
  const moved = booked.getByRole("listitem").filter({ hasText: OTHER });
  await expect(moved).toHaveCount(1);
  await expect(booked.getByRole("listitem").filter({ hasText: CUSTOMER })).toHaveCount(0);

  await moved.getByRole("button", { name: "Change customer" }).click();
  await detail.getByRole("button", { name: "Remove" }).click();
  await expect(detail).toBeHidden();
  const empty = booked.getByRole("listitem").filter({ hasText: "10:00 AM" }).filter({ hasText: "No customer linked" });
  await expect(empty).toHaveCount(1);
  await expect(empty.getByRole("button", { name: "Link a customer" })).toBeVisible();

  expect((await writes(page, "booking.contact.link")).map((w) => (w.payload as { expectedRevision: number }).expectedRevision))
    .toEqual([0, 1]);
  expect((await writes(page, "booking.contact.unlink"))
    .map((w) => [w.outcome, (w.payload as { expectedRevision: number }).expectedRevision])).toEqual([["applied", 2]]);
  await navTo(page, "Home", "This week");
  await expect(region(page, "Next appointments")).not.toContainText(OTHER);
});

for (const c of [
  { name: "keeps the booking when the link fails and offers Link again",
    hook: () => window.__zsDemo!.failNextBookingLink(), alert: "could not add Ines Achterberg",
    outcomes: [["applied"]] },
  { name: "Link again after someone else linked first reads the booking and links with its revision",
    hook: () => window.__zsDemo!.raceNextBookingLink(), alert: "Someone else changed this booking's customer",
    outcomes: [["rejected", 0], ["applied", 1]] },
] as const) {
  test(c.name, async ({ page }) => {
    const dialog = await bookRepairTenAm(page);
    await page.evaluate(c.hook);
    await dialog.getByRole("button", { name: /^Book 10:00 AM for / }).click();
    if (c.outcomes.length === 1) await expect(tid(dialog, "booked-panel")).toContainText("Booked");
    await expect(dialog.getByRole("alert")).toContainText(c.alert);
    expect(await writes(page, "booking.create")).toHaveLength(1);

    await dialog.getByRole("button", { name: "Link again" }).click();
    await expect(dialog).toBeHidden();
    await expect(region(page, "Booked").getByRole("listitem").filter({ hasText: CUSTOMER })).toHaveCount(1);
    expect(await writes(page, "booking.create")).toHaveLength(1);
    const links = await writes(page, "booking.contact.link");
    expect(c.outcomes.length === 1
      ? links.map((w) => [w.outcome])
      : links.map((w) => [w.outcome, (w.payload as { expectedRevision: number }).expectedRevision])).toEqual(c.outcomes);
  });
}

test("a website booking has no link control", async ({ page }) => {
  await openCalendar(page, { calendar: "Showroom", view: "Day", clock: MONDAY_MORNING });
  await page.getByRole("button", { name: "Next day" }).click();
  const website = region(page, "Booked").getByRole("listitem").filter({ has: tid(page, "website-badge") });
  await expect(website.first()).toBeVisible();
  await expect(website.first().getByRole("button", { name: /customer/i })).toHaveCount(0);
});
