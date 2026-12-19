import { expect, test, type Locator } from "@playwright/test";
import {
  dealCard, dlg, expectFetched, expectIdle, expectWriteOutcomes, h1, OFFLINE_MSG, openAddCustomer,
  openBookingOnFirstOpenDay, openPipeline, region, statusText, tid, writes,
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
    await expect(statusText(page, "Moved to Deposit.")).toBeVisible();
    await expect(region(page, "Pipeline").getByRole("alert")).toHaveCount(0);

    await expectWriteOutcomes(page, "crm.deal.move-stage", ["applied", "replayed"], true);
  });

  test("books another calendar at the same instant with a new key after a lost response", async ({ page }) => {
    await page.goto("/calendar");
    const calendar = (name: string) => page.getByRole("button", { name, exact: true });
    const dialog = dlg(page, "Book an appointment");
    const dayBtns = dialog.getByRole("group").first().getByRole("button");
    const startsOn = async (name: string, index: number) => {
      await calendar(name).click();
      await page.getByRole("button", { name: "Book appointment" }).click();
      await expect(dialog).toBeVisible();
      await dayBtns.nth(index).click();
      await expectIdle(dialog);
      return slotStarts(dialog);
    };
    let day = -1;
    let startsAt: string | undefined;
    for (let i = 0; i < 7 && !startsAt; i += 1) {
      const showroom = await startsOn("Showroom", i);
      await dialog.getByRole("button", { name: "Close" }).first().click();
      if (showroom.length === 0) continue;
      startsAt = (await startsOn("Repair intake", i)).find((s) => showroom.includes(s));
      if (!startsAt) await dialog.getByRole("button", { name: "Close" }).first().click();
      else day = i;
    }
    expect(startsAt, "a start both calendars offer").toBeTruthy();

    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await dialog.locator(`[data-starts-at="${startsAt}"]`).click();
    await dialog.getByRole("button", { name: /^Book / }).click();
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).first().click();

    await calendar("Showroom").click();
    await page.getByRole("button", { name: "Book appointment" }).click();
    await dayBtns.nth(day).click();
    await expectIdle(dialog);
    await expect(dialog.getByText(OFFLINE_MSG)).toHaveCount(0);
    await dialog.locator(`[data-starts-at="${startsAt}"]`).click();
    await dialog.getByRole("button", { name: /^Book / }).click();
    await expect(statusText(page, /^Booked /)).toBeVisible();

    await expectWriteOutcomes(page, "booking.create", ["applied", "applied"], false);
  });

  test("retries a booking after a lost response and gets the booking it already made", async ({ page }) => {
    await page.goto("/calendar");
    const { dialog, slots } = await openBookingOnFirstOpenDay(page);
    await slots.first().click();
    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await dialog.getByRole("button", { name: /^Book / }).click();
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await dialog.getByRole("button", { name: /^Book / }).click();
    await expect(statusText(page, /^Booked /)).toBeVisible();
    await expectWriteOutcomes(page, "booking.create", ["applied", "replayed"], true);
  });

  test("a late answer from an earlier booking attempt cannot close or toast the reopened dialog", async ({ page }) => {
    await page.goto("/calendar");
    const { dialog, slots } = await openBookingOnFirstOpenDay(page);
    await slots.first().click();
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_500));
    await dialog.getByRole("button", { name: /^Book / }).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Book appointment" }).click();
    await expect(dialog).toBeVisible();
    await expect.poll(async () => (await writes(page, "booking.create")).length, { timeout: 5_000 }).toBe(1);
    await page.waitForTimeout(300);
    await expect(dialog).toBeVisible();
    await expect(statusText(page, /^Booked /)).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });

  test("retries a new customer after a lost response without a second record", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Ines Vautrin", "ines.vautrin@example.com");
    await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await dialog.getByRole("button", { name: "Save customer" }).click();
    await expect(dialog.getByText(OFFLINE_MSG)).toBeVisible();
    await dialog.getByRole("button", { name: "Save customer" }).click();
    await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/);
    await expect(h1(page, "Ines Vautrin")).toBeVisible();
    await expectWriteOutcomes(page, "crm.contact.create-or-find", ["applied", "replayed"], true);
  });

  test("a late answer from an earlier customer save cannot close, clear or leave a newer draft", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Rosalind Achterberg", "rosalind.achterberg@example.com");
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_500));
    await dialog.getByRole("button", { name: "Save customer" }).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await openAddCustomer(page, "Second draft", "second.draft@example.com");
    await expect.poll(async () => (await writes(page, "crm.contact.create-or-find")).length, { timeout: 5_000 }).toBe(1);
    await page.waitForTimeout(300);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Name")).toHaveValue("Second draft");
    await expect(dialog.getByLabel("Email")).toHaveValue("second.draft@example.com");
    await expect(dialog.getByRole("button", { name: "Save customer" })).toBeEnabled();
    await expect(page).toHaveURL(/\/customers$/);
    await expect(statusText(page, /^Added /)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByLabel("Search customers").fill("Achterberg");
    await expect(page.getByRole("link", { name: /Rosalind Achterberg/ })).toBeVisible();
  });

  test("a late customer save into a closed dialog confirms itself without navigating", async ({ page }) => {
    await page.goto("/customers");
    const dialog = await openAddCustomer(page, "Teodor Lindqvist", "teodor.lindqvist@example.com");
    await page.evaluate(() => window.__zsDemo!.delayNextWrite(1_000));
    await dialog.getByRole("button", { name: "Save customer" }).click();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(statusText(page, "Added Teodor Lindqvist.")).toBeVisible();
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/customers$/);
    await expect(dialog).toBeHidden();
  });

  test("a failed reload after a deal conflict says so and keeps the move off until a reload works", async ({ page }, info) => {
    await openPipeline(page, info.project.name === "phone", "Design");
    const title = "Custom engagement ring, 2 ct oval";
    const ring = dealCard(page, title);
    const board = region(page, "Pipeline");
    const dealId = await ring.getAttribute("data-deal-id");
    await page.evaluate((id) => {
      window.__zsDemo!.editDealElsewhere(id!);
      window.__zsDemo!.failDealReads(true);
    }, dealId);
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    const note = page.locator("#deal-reload-needed");
    await expect(note).toContainText("the board could not reload", { timeout: 10_000 });
    await expect(note.getByRole("alert")).toContainText(OFFLINE_MSG);
    await expect(board.getByText(/^Someone changed .+\. Reloaded\.$/)).toHaveCount(0);
    await expect(statusText(page, /^Someone changed .+\. Reloaded\.$/)).toHaveCount(0);
    await expect(ring.getByRole("combobox")).toBeDisabled();
    await expect(ring.getByRole("combobox")).toHaveAccessibleDescription(/could not reload/);
    await expect(ring.locator("option:checked")).toHaveText("Design");

    await page.evaluate(() => window.__zsDemo!.failDealReads(false));
    await note.getByRole("button", { name: "Try again" }).click();
    await expect(board.getByRole("alert")).toHaveText(`Someone changed ${title}. Reloaded.`);
    await expect(note).toHaveCount(0);
    await expect(ring.getByRole("combobox")).toBeEnabled();
    await expectFetched(page);
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    await expect(statusText(page, "Moved to Deposit.")).toBeVisible();
  });
});
