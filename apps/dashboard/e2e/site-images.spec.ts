import { expect, test, type Page } from "@playwright/test";
import { openPage, shot, statusText, tid } from "./helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGM4ISf3X07uxH8AECsEBxOnYNoAAAAASUVORK5CYII=",
  "base64",
);
const WORKER = { timeout: 15_000 };
const images = (page: Page) => tid(page, "site-images");
const edits = (page: Page) => tid(images(page), "image-variant");
const openImages = async (page: Page) => {
  await openPage(page, "/site", "Site");
  await expect(images(page).getByRole("button", { name: "Upload a photo" })).toBeVisible();
};

test("uploads a photo, approves one edit and rejects another (image-port.md IM-24)", async ({ page }, info) => {
  await openImages(page);
  await tid(images(page), "image-upload-input").setInputFiles({ name: "ring.png", mimeType: "image/png", buffer: PNG });
  await expect(statusText(page, "Photo uploaded. Pick an edit for it below.")).toBeVisible();
  await expect(images(page).getByRole("button", { name: /^Photo 2, uploaded/ })).toHaveAttribute("aria-pressed", "true");
  await expect(tid(images(page), "image-photo-picked")).toContainText("2 by 1 pixels");
  await expect(images(page).getByText("No edits of this photo yet.", { exact: false })).toBeVisible();

  const preset = images(page).getByLabel("Edit", { exact: true });
  await expect(preset).toHaveValue("background_remove");
  await images(page).getByRole("button", { name: "Make image" }).click();
  await expect(edits(page)).toHaveCount(1);
  const removal = edits(page).first();
  await expect(tid(removal, "image-variant-status")).toHaveText(/Waiting|Working/);
  await expect(tid(removal, "image-variant-status")).toHaveText("Ready to review", WORKER);
  await expect(tid(removal, "image-variant-summary")).toHaveAttribute("aria-live", "polite");
  await expect(statusText(page, "Making your image.")).toHaveCount(0);
  await expect(removal.getByRole("img", { name: "Original photo" })).toBeVisible();
  await expect(removal.getByRole("img", { name: "Edited image: Remove background" })).toBeVisible();
  for (const t of ["$0.08", "Test adapter (fake)", "fake-matte-v1", "none: test double with no weights"]) {
    await expect(tid(removal, "image-variant-provenance")).toContainText(t);
  }
  await shot(page, "24-site-images-staged", info.project.name);

  await removal.getByRole("button", { name: "Approve the edit: Remove background" }).click();
  await expect(tid(removal, "image-variant-status")).toHaveText("Approved");
  await expect(statusText(page, "Approved. It is being added to your images.")).toBeVisible();
  await expect(removal.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
  await expect(removal.getByRole("heading", { level: 3, name: "Remove background" })).toBeFocused();
  await expect(tid(removal, "image-variant-summary")).toHaveText("In your images, ready to use on your site.", WORKER);

  await preset.selectOption("studio_background_swap");
  const make = images(page).getByRole("button", { name: "Make image" });
  await expect(make).toBeDisabled();
  await expect(tid(images(page), "disabled-reason")).toHaveText("Describe the background first.");
  await images(page).getByLabel("Describe the background").fill("Slate with soft light");
  await make.click();
  await expect(edits(page)).toHaveCount(2);
  const swap = edits(page).filter({ hasText: "Studio background: Slate with soft light" });
  await expect(tid(swap, "image-variant-status")).toHaveText("Ready to review", WORKER);
  await expect(tid(swap, "image-variant-provenance")).toContainText("$0.20");
  await swap.getByRole("button", { name: "Reject the edit: Studio background: Slate with soft light" }).click();
  await expect(tid(swap, "image-variant-status")).toHaveText("Rejected");
  await expect(tid(swap, "image-variant-summary")).toHaveText("You turned this one down. It will not be used.");
  await expect(swap.getByRole("img", { name: /^Edited image/ })).toHaveCount(0);
  await expect(swap.getByRole("button", { name: /^(Approve|Reject)/ })).toHaveCount(0);
  await expect(swap.getByRole("heading", { level: 3, name: "Studio background: Slate with soft light" })).toBeFocused();
  await expect(tid(edits(page).filter({ hasText: "Remove background" }), "image-variant-status")).toHaveText("Approved");
  await shot(page, "25-site-images-decided", info.project.name);
});

test("says in plain words why an edit failed", async ({ page }) => {
  await openImages(page);
  const failed = edits(page).filter({ hasText: "Studio background: White marble with soft morning light" });
  await expect(tid(failed, "image-variant-status")).toHaveText("Failed");
  await expect(tid(failed, "image-variant-summary"))
    .toHaveText("We could not pick out the item clearly enough. Try a photo with a plainer background.");
  await page.evaluate(() => window.__zsDemo!.failNextImageJob("insufficient_funds"));
  await images(page).getByLabel("Edit", { exact: true }).selectOption("upscale_2k");
  await images(page).getByRole("button", { name: "Make image" }).click();
  const upscale = edits(page).filter({ hasText: "Enlarge to 2K" });
  await expect(tid(upscale, "image-variant-status")).toHaveText("Failed", WORKER);
  await expect(tid(upscale, "image-variant-summary"))
    .toHaveText("Your balance was too low for this edit. Add funds, then try again.");
  await expect(upscale.getByRole("button", { name: /^(Approve|Reject)/ })).toHaveCount(0);
});
