import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, clickBtn, clickLnk, dlg, expectHidden, expectNoOverflow, expectStatus, expectTids, expectValues, expectVisible,
  fillLabels, lnk, navTo, openAccountItem, openPage, region, tid, writes,
} from "./helpers";

const DEMO_NAME = "Halden & Rowe Fine Jewelry";
const biz = (page: Page) => region(page, "Business");
const profileWrites = (page: Page) => writes(page, "business.profile.update");
const expectDemoSaved = (page: Page) => expectStatus(page, "Saved in this demo only");
async function openSettings(page: Page) {
  await openPage(page, "/", "This week");
  await openAccountItem(page, "Settings");
  await expect(biz(page).getByLabel("Business name")).toHaveValue(DEMO_NAME);
}

test("an owner saves the business form and the Home header shows the new name", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  const save = btn(card, "Save changes");
  await expect(save).toBeDisabled();
  await expect(card.getByText(/This is sample data\. Saving works here/)).toBeVisible();
  await fillLabels(card, { "Business name": "Halden & Rowe London", "Legal name": "Halden & Rowe Ltd" });
  await card.getByLabel("Time zone").selectOption("Europe/London");
  await card.getByLabel("Currency").selectOption("EUR");
  await expect(save).toBeEnabled();
  await save.click();
  const toast = page.getByRole("status").filter({ hasText: "Saved in this demo only" });
  await expect(toast).toContainText("sample data");
  await expect(toast).not.toContainText("saved to your business");
  await expect(save).toBeDisabled();
  const log = await profileWrites(page);
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({
    outcome: "applied",
    payload: {
      expectedRevision: 1,
      changes: { displayName: "Halden & Rowe London", legalName: "Halden & Rowe Ltd", timeZone: "Europe/London", currency: "EUR" },
    },
  });
  await navTo(page, "Home", "This week");
  await expect(lnk(page, /^Halden & Rowe London\s*, home$/).filter({ visible: true })).toBeVisible();
});

test("a new deal starts at the business currency and a priced deal keeps its own (BP-8)", async ({ page }) => {
  await openSettings(page);
  await biz(page).getByLabel("Currency").selectOption("EUR");
  await clickBtn(biz(page), "Save changes");
  await expectDemoSaved(page);
  await navTo(page, "Customers");
  await clickLnk(page, "Pipeline");
  await expect(page.getByRole("heading", { name: "Pipeline" })).toBeAttached();
  const dialog = dlg(page, "Deal details");
  await clickBtn(page, "Edit details of Matching wedding bands");
  await expect(dialog.getByLabel("Currency")).toHaveValue("EUR");
  await clickBtn(dialog, "Cancel");
  await expectHidden(dialog);
  await clickBtn(page, "Edit details of Emerald cocktail ring commission");
  await expect(dialog.getByLabel("Currency")).toHaveValue("USD");
});

test("holds the fields while a save is in flight, so a later edit is not wiped by its answer", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  await card.getByLabel("Legal name").fill("Halden & Rowe Ltd");
  await page.evaluate(() => window.__zsDemo!.delayNextWrite(800));
  await clickBtn(card, "Save changes");
  await expect(card.getByLabel("Business phone")).toBeDisabled();
  await expect(btn(card, "Save changes")).toBeDisabled();
  await expect(card.getByLabel("Business phone")).toBeEnabled();
  await expect(card.getByLabel("Legal name")).toHaveValue("Halden & Rowe Ltd");
});

test("refuses a phone field that holds only punctuation instead of clearing the number", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  await card.getByLabel("Business phone").fill("+44 20 7946 0000");
  await clickBtn(card, "Save changes");
  await expectDemoSaved(page);
  await card.getByLabel("Business phone").fill("---");
  await clickBtn(card, "Save changes");
  await expect(card.getByText("Enter a phone number with country code, like +1 212 555 0142.")).toBeVisible();
  expect(await profileWrites(page)).toHaveLength(1);
});

test("staff see the form read-only with the reason", async ({ page }) => {
  await openSettings(page);
  await actAs(page, "staff");
  const card = biz(page);
  await expect(card.getByText("Only an owner can change business details.")).toBeVisible();
  await expect(card.getByLabel("Business name")).toBeDisabled();
  await expect(btn(card, "Save changes")).toBeDisabled();
  expect(await profileWrites(page)).toEqual([]);
});

test("a save made after another owner's is refused and the form takes their values (BP-4)", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  await page.evaluate(() => window.__zsDemo!.editBusinessElsewhere({ legalName: "Other Owner Ltd" }));
  await card.getByLabel("Business name").fill("Halden & Rowe Studio");
  await clickBtn(card, "Save changes");
  await expectVisible(tid(card, "business-stale"));
  await expectValues(card, { "Legal name": "Other Owner Ltd", "Business name": DEMO_NAME });
});

test("an owner sets opening hours, a tone of voice and a policy on a phone, each with who set it (BP-16..BP-20)", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  await expectTids(card, {
    "provenance-hours": /Not set\. Agents say this is not known/, "provenance-tone": /Not set/, "provenance-policies": /Not set/,
  });
  await card.getByRole("switch", { name: "Open on Monday" }).click();
  await expect(card.getByLabel("Monday opens")).toHaveValue("");
  await fillLabels(card, { "Monday opens": "09:00", "Monday closes": "17:30", "Tone of voice": "Warm and plain." });
  await card.getByRole("switch", { name: "Open on Saturday" }).click();
  await fillLabels(card, { "Saturday opens": "10:00", "Saturday closes": "13:00" });
  await clickBtn(card, "Add a policy");
  await card.getByLabel("Title").fill("Cancellation");
  await card.getByLabel("Policy", { exact: true }).fill("Give us 24 hours' notice.");
  await expect(btn(card, "Remove Cancellation")).toHaveText("Remove");
  await expectNoOverflow(page);
  await clickBtn(card, "Save changes");
  await expectDemoSaved(page);
  await expectTids(card, {
    "provenance-hours": /^Set by an owner on /, "provenance-tone": /^Set by an owner on /, "provenance-policies": /^Set by an owner on /,
  });
  await expect(tid(card, "policy-row")).toContainText(/Set by an owner on /);
  expect((await profileWrites(page)).at(-1)!.payload).toMatchObject({
    changes: {
      hours: { mon: { open: "09:00", close: "17:30" }, tue: null, sat: { open: "10:00", close: "13:00" }, sun: null },
      tone: "Warm and plain.", policies: [{ title: "Cancellation", text: "Give us 24 hours' notice." }],
    },
  });
});

test("a policy with the longest title still fits a phone, and Remove keeps the title in its name (BP-18)", async ({ page }) => {
  await openSettings(page);
  const card = biz(page);
  const title = "W".repeat(60);
  await clickBtn(card, "Add a policy");
  await card.getByLabel("Title").fill(title);
  await expect(btn(card, `Remove ${title}`)).toHaveText("Remove");
  await expectNoOverflow(page);
});
