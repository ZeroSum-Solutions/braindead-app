import { expect, test } from "@playwright/test";
import { btn, clickBtn, dlg, expectGone, expectIdle, submitDlg, writes } from "./helpers";

const OCCURRENCES = [
  { label: "1:30 AM EDT", startsAt: "2026-11-01T05:30:00.000Z" },
  { label: "1:30 AM EST", startsAt: "2026-11-01T06:30:00.000Z" },
];

test("books each of the two 1:30 AMs of a fall-back night and sends its own instant", async ({ page }) => {
  await page.clock.setSystemTime(new Date("2026-10-31T16:00:00Z"));
  await page.goto("/calendar");
  await clickBtn(page, "Repair intake", true);
  await page.evaluate(() => window.__zsDemo!.setOpenHours(7, [0, 240]));

  for (const occ of OCCURRENCES) {
    await clickBtn(page, "Book appointment");
    const dialog = dlg(page, "Book an appointment");
    await clickBtn(dialog, "Sun Nov 1");
    await expectIdle(dialog);
    const slot = btn(dialog, occ.label, true);
    await expect(slot).toHaveText(occ.label);
    await expect(slot).toHaveAttribute("data-starts-at", occ.startsAt);
    await expectGone(btn(dialog, /^1:30 AM$/));
    await slot.click();
    await submitDlg(page, dialog, `Book ${occ.label}`, `Booked Sun, Nov 1 at ${occ.label}.`, true);
  }
  expect((await writes(page, "booking.create")).map((w) => [w.outcome, (w.payload as { startsAt: string }).startsAt]))
    .toEqual(OCCURRENCES.map((o) => ["applied", o.startsAt]));
});
