import { expect, test } from "@playwright/test";
import { openCalendar, region, statusText, tid, viewportShot, writes } from "./helpers";

// booking.md B-37..B-43: seeded Monday 3:00 PM NY repair appointment (19:00 UTC).
const AFTER_START = new Date("2026-10-26T21:00:00.000Z");
const BEFORE_START = new Date("2026-10-26T12:00:00.000Z");

test("marks a started appointment Completed, then changes it to No-show", async ({ page }, info) => {
  await openCalendar(page, { calendar: "Repair intake", clock: AFTER_START });
  const row = region(page, "Booked").getByRole("listitem").filter({ has: tid(page, "outcome-control") });
  await expect(row).toHaveCount(1);
  await expect(tid(row, "outcome-badge")).toHaveCount(0);
  const group = row.getByRole("group", { name: /^Outcome of the appointment at / });
  const completed = group.getByRole("button", { name: "Completed" });
  const noShow = group.getByRole("button", { name: "No-show" });
  await expect(completed).toHaveAttribute("aria-pressed", "false");
  await expect(noShow).toHaveAttribute("aria-pressed", "false");
  expect((await completed.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await completed.click();
  await expect(statusText(page, /^Marked .* completed\. A review request can follow\.$/)).toBeVisible();
  await expect(tid(row, "outcome-badge")).toHaveAttribute("data-outcome", "completed");
  await expect(tid(row, "outcome-badge")).toHaveText("Completed");
  await expect(completed).toHaveAttribute("aria-pressed", "true");
  await viewportShot(page, "booking-outcome-completed", info.project.name);

  await noShow.click();
  await expect(statusText(page, /^Marked .* as a no-show\. A review request that has not gone out yet will not be sent\.$/)).toBeVisible();
  await expect(tid(row, "outcome-badge")).toHaveAttribute("data-outcome", "no_show");
  await expect(noShow).toHaveAttribute("aria-pressed", "true");
  await expect(completed).toHaveAttribute("aria-pressed", "false");
  expect((await writes(page, "booking.outcome.set")).map((w) => [w.outcome, w.payload])).toEqual([
    ["applied", { bookingId: expect.any(String), outcome: "completed" }],
    ["applied", { bookingId: expect.any(String), outcome: "no_show" }],
  ]);
  await noShow.click();
  expect(await writes(page, "booking.outcome.set")).toHaveLength(2);
});

test("an appointment that has not started shows no outcome control", async ({ page }) => {
  await openCalendar(page, { calendar: "Repair intake", clock: BEFORE_START });
  await expect(region(page, "Booked").getByRole("listitem").first()).toBeVisible();
  await expect(tid(page, "outcome-control")).toHaveCount(0);
  expect(await writes(page, "booking.outcome.set")).toEqual([]);
});
