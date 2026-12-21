import { expect, test, type Page } from "@playwright/test";
import {
  btn, clickAndStatus, clickBtn, dlg, expectAlert, expectDialogInset, expectGone, expectStatus, fillAndClick,
  openPipeline, submitDlg, viewportShot, writes,
} from "./helpers";

async function openEditor(page: Page) {
  await openPipeline(page, false);
  await clickBtn(page, "Edit stages");
  const dialog = dlg(page, "Edit stages");
  await expect(dialog).toBeVisible();
  return dialog;
}

test("adds, renames and reorders stages, and the board follows", async ({ page }, info) => {
  const dialog = await openEditor(page);
  await fillAndClick(dialog, { "New stage": "Quote sent" }, "Add stage");
  await expectStatus(page, "Added Quote sent.");
  await expect(dialog.locator('[data-stage-row="Quote sent"]')).toBeVisible();
  await clickBtn(dialog, "Rename Quote sent");
  await fillAndClick(dialog, { "New name for Quote sent": "Quote" }, "Save", true);
  await expectStatus(page, "Renamed to Quote.");
  await clickBtn(dialog, "Move Quote earlier");
  await expect(dialog.locator("[data-stage-row]").nth(4)).toHaveAttribute("data-stage-row", "Quote");
  await expect(btn(dialog, "Move Quote earlier")).toBeFocused();
  await expectDialogInset(page);
  await viewportShot(page, "pipeline-stage-editor", info.project.name);
  await submitDlg(page, dialog, "Done");
  if (info.project.name === "desktop") {
    expect(await page.locator("[data-stage]").evaluateAll((ns) => ns.map((n) => n.getAttribute("data-stage"))))
      .toEqual(["Inquiry", "Consultation", "Design", "Deposit", "Quote", "Delivered"]);
  }
  expect((await writes(page, "crm.stage.reorder")).map((w) => w.outcome)).toEqual(["applied"]);
});

test("archives a stage with deals into another stage, then restores it", async ({ page }) => {
  const dialog = await openEditor(page);
  const row = dialog.locator('[data-stage-row="Design"]');
  await expect(row).toContainText(/\d+ deals?/);
  await clickBtn(row, "Archive Design");
  const panel = row.getByRole("group", { name: "Archive Design" });
  await panel.getByLabel("Move its deals to").selectOption({ label: "Deposit" });
  await clickAndStatus(page, panel, "Archive stage", "Archived Design.");
  await expectGone(dialog.locator('[data-stage-row="Design"]'));
  await expect(dialog.locator('[data-archived-stage="Design"]')).toBeVisible();
  await clickAndStatus(page, dialog, "Restore Design", "Restored Design.");
  await expect(dialog.locator('[data-stage-row="Design"]')).toBeVisible();
  await expectGone(dialog.locator('[data-archived-stage="Design"]'));
  expect((await writes(page, "crm.stage.archive")).map((w) => w.outcome)).toEqual(["applied"]);
});

test("says so when a stage name is already in use", async ({ page }) => {
  const dialog = await openEditor(page);
  await fillAndClick(dialog, { "New stage": "inquiry" }, "Add stage");
  await expectAlert(dialog, "Another stage already has that name.", true);
});
