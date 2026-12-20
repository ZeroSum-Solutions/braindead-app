import { expect, test } from "@playwright/test";
import { clickLnk, expectGone, expectVisible, h1, shot } from "./helpers";

test("opens a voicemail transcript with two speakers, and explains a failed upload", async ({ page }, info) => {
  await page.goto("/inbox");
  await clickLnk(page, "Transcripts");
  await expect(page).toHaveURL(/\/inbox\/transcripts$/);
  await expectVisible(h1(page, "Transcripts"), page.getByText("Pick a recording"));
  await expect(page.locator("[data-job]")).toHaveCount(3);
  await page.locator("[data-job]").filter({ hasText: "Voicemail" }).click();
  const segs = page.locator("[data-segment]");
  await expect(segs).toHaveCount(3);
  for (const [i, text] of [[0, "Speaker 1"], [0, "sapphire halo ring"], [1, "Speaker 2"], [2, "Speaker 1"]] as const) {
    await expect(segs.nth(i)).toContainText(text);
  }
  await shot(page, "40-transcript", info.project.name);
  await page.locator("[data-job]").filter({ hasText: "Could not transcribe" }).click();
  await expect(page.getByText("This file type is not supported")).toBeVisible();
  await expectGone(segs);
});
