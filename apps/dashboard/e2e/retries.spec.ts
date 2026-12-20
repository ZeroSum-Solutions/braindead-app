import { expect, test, type Locator } from "@playwright/test";
import {
  btn, clickBtn, dealCard, dlg, expectAlert, expectFetched, expectGone, expectHidden, expectIdle, expectStatus, expectValues,
  expectVisible, expectWriteOutcomes, h1, lnk, OFFLINE_MSG, openAddCustomer, openBookingOnFirstOpenDay, openPipeline, region,
  statusText, tid, writes,
} from "./helpers";

const slotStarts = (dialog: Locator) =>
  tid(dialog, "slot-list").getByRole("button").evaluateAll((btns) => btns.map((b) => b.getAttribute("data-starts-at")!));

test.describe("idempotent retries", () => {
  test("retries a deal move after a lost response with the same key", async ({ page }, info) => {
    await openPipeline(page, info.project.name === "phone", "Design");
    const ring = dealCard(page, "Custom engagement ring, 2 ct oval");
    await page.evaluate(() => window.__zsDemo!.loseNextResponse({ goOffline: true }));
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    await expect(region(page, "Pipeline").getByText(OFFLINE_MSG).first()).toBeVisible();
    await expectFetched(page);
    await expect(ring.locator("option:checked")).toHaveText("Design");
    await page.evaluate(() => window.__zsDemo!.setOffline(false));
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    await expectStatus(page, "Moved to Deposit.");
    await expectGone(region(page, "Pipeline").getByRole("alert"));
    await expectWriteOutcomes(page, "crm.deal.move-stage", ["applied", "replayed"], true);
  });

  test("books another calendar at the same instant with a new key after a lost response", async ({ page }) => {
    await page.goto("/calendar");
    const dialog = dlg(page, "Book an appointment");
    const dayBtns = dialog.getByRole("group").first().getByRole("button");
    const startsOn = async (name: string, index: number) => {
      await clickBtn(page, name, true);
      await clickBtn(page, "Book appointment");
      await expect(dialog).toBeVisible();
      await dayBtns.nth(index).click();
      await expectIdle(dialog);
      return slotStarts(dialog);
    };
    let day = -1;
    let startsAt: string | undefined;
    for (let i = 0; i < 7 && !startsAt; i += 1) {
      const showroom = await startsOn("Showroom", i);
      await btn(dialog, "Close").first().click();
      if (!showroom.length) continue;
      startsAt = (await startsOn("Repair intake", i)).find((s) => showroom.includes(s));
      if (!startsAt) await btn(dialog, "Close").first().click();
      else day = i;
    }
    expect(startsAt, "a start both calendars offer").toBeTruthy();
    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await dialog.locator(`[data-starts-at="${startsAt}"]`).click();
    await clickBtn(dialog, /^Book /);
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await btn(dialog, "Close").first().click();
    await clickBtn(page, "Showroom", true);
    await clickBtn(page, "Book appointment");
    await dayBtns.nth(day).click();
    await expectIdle(dialog);
    await expectGone(dialog.getByText(OFFLINE_MSG));
    await dialog.locator(`[data-starts-at="${startsAt}"]`).click();
    await clickBtn(dialog, /^Book /);
    await expectStatus(page, /^Booked /);
    await expectWriteOutcomes(page, "booking.create", ["applied", "applied"], false);
  });

  test("retries a booking after a lost response and gets the booking it already made", async ({ page }) => {
    await page.goto("/calendar");
    const { dialog, slots } = await openBookingOnFirstOpenDay(page);
    await slots.first().click();
    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await clickBtn(dialog, /^Book /);
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await clickBtn(dialog, /^Book /);
    await expectStatus(page, /^Booked /);
    await expectWriteOutcomes(page, "booking.create", ["applied", "replayed"], true);
  });

  test("a late answer from an earlier booking attempt cannot close or toast the reopened dialog", async ({ page }) => {
    await page.goto("/calendar");
    const { dialog, slots } = await openBookingOnFirstOpenDay(page);
    await slots.first().click();
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_500));
    await clickBtn(dialog, /^Book /);
    await page.keyboard.press("Escape");
    await expectHidden(dialog);
    await clickBtn(page, "Book appointment");
    await expect(dialog).toBeVisible();
    await expect.poll(async () => (await writes(page, "booking.create")).length, { timeout: 5_000 }).toBe(1);
    await page.waitForTimeout(300);
    await expect(dialog).toBeVisible();
    await expectGone(statusText(page, /^Booked /), dialog.getByRole("alert"));
  });

  test("retries a new customer after a lost response without a second record", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Ines Vautrin", "ines.vautrin@example.com");
    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await clickBtn(dialog, "Save customer");
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await clickBtn(dialog, "Save customer");
    await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/);
    await expect(h1(page, "Ines Vautrin")).toBeVisible();
    await expectWriteOutcomes(page, "crm.contact.create-or-find", ["applied", "replayed"], true);
  });

  test("a late answer from an earlier customer save cannot close, clear or leave a newer draft", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Rosalind Achterberg", "rosalind.achterberg@example.com");
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_500));
    await clickBtn(dialog, "Save customer");
    await page.keyboard.press("Escape");
    await expectHidden(dialog);
    await openAddCustomer(page, "Second draft", "second.draft@example.com");
    await expect.poll(async () => (await writes(page, "crm.contact.create-or-find")).length, { timeout: 5_000 }).toBe(1);
    await page.waitForTimeout(300);
    await expectVisible(dialog);
    await expectValues(dialog, { Name: "Second draft", Email: "second.draft@example.com" });
    await expect(btn(dialog, "Save customer")).toBeEnabled();
    await expect(page).toHaveURL(/\/customers$/);
    await expectGone(statusText(page, /^Added /));
    await page.keyboard.press("Escape");
    await page.getByLabel("Search customers").fill("Achterberg");
    await expect(lnk(page, /Rosalind Achterberg/)).toBeVisible();
  });

  test("a late customer save into a closed dialog confirms itself without navigating", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Teodor Lindqvist", "teodor.lindqvist@example.com");
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_000));
    await clickBtn(dialog, "Save customer");
    await page.keyboard.press("Escape");
    await expectHidden(dialog);
    await expectStatus(page, "Added Teodor Lindqvist.");
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/customers$/);
    await expectHidden(dialog);
  });

  test("a failed reload after a deal conflict says so and keeps the move off until a reload works", async ({ page }, info) => {
    await openPipeline(page, info.project.name === "phone", "Design");
    const title = "Custom engagement ring, 2 ct oval";
    const ring = dealCard(page, title);
    const board = region(page, "Pipeline");
    const dealId = await ring.getAttribute("data-deal-id");
    await page.evaluate((id) => { window.__zsDemo!.editDealElsewhere(id!); window.__zsDemo!.failDealReads(true); }, dealId);
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    const note = page.locator("#deal-reload-needed");
    await expect(note).toContainText("the board could not reload", { timeout: 10_000 });
    await expectAlert(note, OFFLINE_MSG, true);
    await expectGone(board.getByText(/^Someone changed .+\. Reloaded\.$/), statusText(page, /^Someone changed .+\. Reloaded\.$/));
    await expect(ring.getByRole("combobox")).toBeDisabled();
    await expect(ring.getByRole("combobox")).toHaveAccessibleDescription(/could not reload/);
    await expect(ring.locator("option:checked")).toHaveText("Design");
    await page.evaluate(() => window.__zsDemo!.failDealReads(false));
    await clickBtn(note, "Try again");
    await expectAlert(board, `Someone changed ${title}. Reloaded.`);
    await expectGone(note);
    await expect(ring.getByRole("combobox")).toBeEnabled();
    await expectFetched(page);
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    await expectStatus(page, "Moved to Deposit.");
  });
});
