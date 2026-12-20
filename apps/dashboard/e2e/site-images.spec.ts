import { expect, test, type Page } from "@playwright/test";
import {
  btn, clickBtn, expectGone, expectStatus, expectTexts, expectTids, expectVisible, openPage, shot, statusText, tid,
} from "./helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGM4ISf3X07uxH8AECsEBxOnYNoAAAAASUVORK5CYII=", "base64",
);
const WORKER = { timeout: 15_000 };
const images = (page: Page) => tid(page, "site-images");
const edits = (page: Page) => tid(images(page), "image-variant");
const openImages = async (page: Page) => {
  await openPage(page, "/site", "Site");
  await expect(btn(images(page), "Upload a photo")).toBeVisible();
};

test("uploads a photo, approves one edit and rejects another (image-port.md IM-24)", async ({ page }, info) => {
  await openImages(page);
  await tid(images(page), "image-upload-input").setInputFiles({ name: "ring.png", mimeType: "image/png", buffer: PNG });
  await expectStatus(page, "Photo uploaded. Pick an edit for it below.");
  await expect(btn(images(page), /^Photo 2, uploaded/)).toHaveAttribute("aria-pressed", "true");
  await expect(tid(images(page), "image-photo-picked")).toContainText("2 by 1 pixels");
  await expect(images(page).getByText("No edits of this photo yet.", { exact: false })).toBeVisible();

  const preset = images(page).getByLabel("Edit", { exact: true });
  await expect(preset).toHaveValue("background_remove");
  await clickBtn(images(page), "Make image");
  await expect(edits(page)).toHaveCount(1);
  const removal = edits(page).first();
  await expect(tid(removal, "image-variant-status")).toHaveText(/Waiting|Working/);
  await expect(tid(removal, "image-variant-status")).toHaveText("Ready to review", WORKER);
  await expect(tid(removal, "image-variant-summary")).toHaveAttribute("aria-live", "polite");
  await expectGone(statusText(page, "Making your image."));
  await expectVisible(
    removal.getByRole("img", { name: "Original photo" }), removal.getByRole("img", { name: "Edited image: Remove background" }),
  );
  await expectTexts(tid(removal, "image-variant-provenance"), [
    "$0.08", "Test adapter (fake)", "fake-matte-v1", "none: test double with no weights",
  ]);
  await shot(page, "24-site-images-staged", info.project.name);

  await clickBtn(removal, "Approve the edit: Remove background");
  await expect(tid(removal, "image-variant-status")).toHaveText("Approved");
  await expectStatus(page, "Approved. It is being added to your images.");
  await expectGone(btn(removal, /^Approve/));
  await expect(removal.getByRole("heading", { level: 3, name: "Remove background" })).toBeFocused();
  await expect(tid(removal, "image-variant-summary")).toHaveText("In your images, ready to use on your site.", WORKER);

  await preset.selectOption("studio_background_swap");
  const make = btn(images(page), "Make image");
  await expect(make).toBeDisabled();
  await expect(tid(images(page), "disabled-reason")).toHaveText("Describe the background first.");
  await images(page).getByLabel("Describe the background").fill("Slate with soft light");
  await make.click();
  await expect(edits(page)).toHaveCount(2);
  const swap = edits(page).filter({ hasText: "Studio background: Slate with soft light" });
  await expect(tid(swap, "image-variant-status")).toHaveText("Ready to review", WORKER);
  await expect(tid(swap, "image-variant-provenance")).toContainText("$0.20");
  await clickBtn(swap, "Reject the edit: Studio background: Slate with soft light");
  await expectTids(swap, {
    "image-variant-status": "Rejected", "image-variant-summary": "You turned this one down. It will not be used.",
  });
  await expectGone(swap.getByRole("img", { name: /^Edited image/ }), btn(swap, /^(Approve|Reject)/));
  await expect(swap.getByRole("heading", { level: 3, name: "Studio background: Slate with soft light" })).toBeFocused();
  await expect(tid(edits(page).filter({ hasText: "Remove background" }), "image-variant-status")).toHaveText("Approved");
  await shot(page, "25-site-images-decided", info.project.name);
});

test("says in plain words why an edit failed", async ({ page }) => {
  await openImages(page);
  const failed = edits(page).filter({ hasText: "Studio background: White marble with soft morning light" });
  await expectTids(failed, {
    "image-variant-status": "Failed",
    "image-variant-summary": "We could not pick out the item clearly enough. Try a photo with a plainer background.",
  });
  await page.evaluate(() => window.__zsDemo!.failNextImageJob("insufficient_funds"));
  await images(page).getByLabel("Edit", { exact: true }).selectOption("upscale_2k");
  await clickBtn(images(page), "Make image");
  const upscale = edits(page).filter({ hasText: "Enlarge to 2K" });
  await expect(tid(upscale, "image-variant-status")).toHaveText("Failed", WORKER);
  await expect(tid(upscale, "image-variant-summary")).toHaveText("Your balance was too low for this edit. Add funds, then try again.");
  await expectGone(btn(upscale, /^(Approve|Reject)/));
});
