import { expect, test } from "@playwright/test";
import { dlg, expectIdle, statusText, writes } from "./helpers";

// Fall-back night in New York: 1:30 AM occurs at 05:30Z (EDT) and 06:30Z (EST).
const OCCURRENCES = [
  { label: "1:30 AM EDT", startsAt: "2026-11-01T05:30:00.000Z" },
  { label: "1:30 AM EST", startsAt: "2026-11-01T06:30:00.000Z" },
];

test("books each of the two 1:30 AMs of a fall-back night and sends its own instant", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2026-10-31T16:00:00Z"));
  await page.goto("/calendar");
  await page.getByRole("button", { name: "Repair intake", exact: true }).click();
  await page.evaluate(() => window.__zsDemo!.setOpenHours(7, [0, 240]));

  for (const occ of OCCURRENCES) {
    await page.getByRole("button", { name: "Book appointment" }).click();
    const dialog = dlg(page, "Book an appointment");
    await dialog.getByRole("button", { name: "Sun Nov 1" }).click();
    await expectIdle(dialog);
    const slot = dialog.getByRole("button", { name: occ.label, exact: true });
    await expect(slot).toHaveText(occ.label);
    await expect(slot).toHaveAttribute("data-starts-at", occ.startsAt);
    await expect(dialog.getByRole("button", { name: /^1:30 AM$/ })).toHaveCount(0);
    await slot.click();
    await dialog.getByRole("button", { name: `Book ${occ.label}`, exact: true }).click();
    await expect(statusText(page, `Booked Sun, Nov 1 at ${occ.label}.`)).toBeVisible();
    await expect(dialog).toBeHidden();
  }
  expect((await writes(page, "booking.create")).map((w) => [w.outcome, (w.payload as { startsAt: string }).startsAt]))
    .toEqual(OCCURRENCES.map((o) => ["applied", o.startsAt]));
});
