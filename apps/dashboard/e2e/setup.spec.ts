import { expect, test, type Locator, type Page } from "@playwright/test";
import { DEMO_BUSINESS, DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import {
  actAs, btn, clickBtn, clickLnk, dlg, expectAlert, expectGone, expectHidden, expectInvalid, expectNoOverflow, expectStatus, expectTexts,
  expectTids, expectValues, fillLabels, h1, lnk, mainNav, navTo, openAccountItem, openAccountMenu, openPage, shot, sw, tid,
} from "./helpers";

test.use({ timezoneId: "Europe/London" });

const TEMPLATES = [
  { id: "jewelry", label: "Jewelry: custom and bridal", stage: "Design approved",
    hours: "Mon–Fri 9:00 AM–5:00 PM", page: "Book a consultation", connections: ["shopify", "google_calendar"] },
  { id: "crafts", label: "Ceramics and crafts: commissions", stage: "Quote sent",
    hours: "Mon–Fri 9:00 AM–5:00 PM", page: "Visit the studio", connections: ["shopify", "google_calendar"] },
  { id: "agency", label: "AI and business agency", stage: "Proposal sent",
    hours: "Mon–Fri 9:00 AM–5:00 PM", page: "Book a discovery call", connections: ["google_calendar"] },
  { id: "fitness", label: "Gym or personal trainer", stage: "Intro booked",
    hours: "Mon–Fri 6:00 AM–8:00 PM", page: "Book a free intro", connections: ["google_calendar"] },
] as const;

const setupLine = (page: Page) => tid(page, "setup-line");
const setUpElsewhere = async (page: Page, id: (typeof TEMPLATES)[number]["id"]) => {
  await openPage(page, "/calendar", "Calendar");
  await page.evaluate((t) => window.__zsDemo!.applyTemplateElsewhere(t, "Europe/London"), id);
};

for (const t of TEMPLATES) {
  test(`an owner sets up the business with ${t.id}, from Home to Home`, async ({ page }, info) => {
    await openPage(page, "/", "This week");
    await expect(setupLine(page)).toHaveText("Your business isn't set up yet. Choose a template");
    await clickLnk(setupLine(page), "Choose a template");
    await expect(h1(page, "Setup")).toBeVisible();
    await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(5);
    if (t.id === "jewelry") await shot(page, "setup-templates", info.project.name);

    const card = tid(page, `template-${t.id}`);
    await expect(card).toContainText(t.page);
    await clickBtn(card, "See the full preview");
    await expect(h1(page, t.label)).toBeFocused();
    await expectTids(page, { "preview-stages": t.stage, "preview-hours": t.hours }, true);
    await expect(page.getByLabel("Time zone")).toHaveValue("Europe/London");
    if (t.id === "jewelry") await shot(page, "setup-preview", info.project.name);

    await clickBtn(page, "Set up with this template");
    await expectStatus(page, `Set up with ${t.label}.`);
    await expect(h1(page, "This week")).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expectGone(setupLine(page));

    await openAccountItem(page, "Setup");
    await expectTids(page, {
      "applied-template": t.label, "applied-page": "Off line", "google-not-connected": "Google Calendar is not connected yet",
    }, true);
    await expect(tid(page, "applied-template")).toContainText("(London)");
    await expect(page.getByRole("main").getByText("Sending stays off until you approve the wording.").first()).toBeVisible();

    await lnk(page.getByRole("main"), "Connections").first().click();
    await expect(h1(page, "Connections")).toBeVisible();
    for (const id of t.connections) await expect(tid(page, `recommended-${id}`)).toHaveText(`Recommended for ${t.label}`);
    expect(await page.locator('[data-testid^="recommended-"]').evaluateAll((ns) => ns.map((n) => n.getAttribute("data-testid"))))
      .toEqual(t.connections.map((id) => `recommended-${id}`));
  });
}

async function openDetails(page: Page) {
  await openPage(page, "/setup", "Setup");
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await expect(h1(page, "About your business")).toBeFocused();
}
/** Acts as soon as a setup was refused, before the screen reads anything again. */
const onRefusal = (page: Page, act: "leave" | "lose the signal") => page.evaluate((what) => {
  const { config } = window.__zsQueryClient!.getMutationCache(), next = config.onError;
  config.onError = (...args) => {
    if (what === "leave") document.querySelector<HTMLElement>('nav a[href="/customers"]')!.click(); else window.__zsDemo!.setOffline(true);
    return next?.(...args);
  };
}, act);
/** In view, and not under the phone's tab bar. */
const clearOfTabBar = async (page: Page, l: Locator) => {
  const [box, bar] = [(await l.boundingBox())!, await mainNav(page).boundingBox()], bottom = page.viewportSize()!.height;
  return box.y > 0 && box.y + box.height < (bar && bar.y > bottom / 2 ? bar.y : bottom);
};
const DETAILS = { "Business name": "Rowe Pianos", "What it does": "We tune and repair pianos.", Services: "Tuning\nRepairs" };
async function fillDetails(page: Page) {
  await fillLabels(page, DETAILS);
  await sw(page, "Open on Monday").click();
  await expectValues(page, { "Monday opens": "", "Monday closes": "" }); // No time is made up.
  await fillLabels(page, { "Monday opens": "10:00", "Monday closes": "18:30" });
}

test("a business outside the four industries gives its details once and is set up (IT-12)", async ({ page }, info) => {
  await openDetails(page);
  await expect(page.getByLabel("Business name")).toHaveValue("Halden & Rowe Fine Jewelry");
  await expect(page.getByLabel("Time zone")).toHaveValue("Europe/London");
  await expectGone(page.locator('input[type="time"]'));
  await fillDetails(page);
  // The next day starts with the times typed last; a midnight close is 00:00.
  await sw(page, "Open on Tuesday").click();
  await expectValues(page, { "Tuesday opens": "10:00", "Tuesday closes": "18:30" });
  await sw(page, "Open on Saturday").click();
  await fillLabels(page, { "Saturday opens": "18:00", "Saturday closes": "00:00" });
  await page.getByLabel("Time zone").selectOption("Asia/Tokyo");
  await expectNoOverflow(page);
  await shot(page, "setup-details", info.project.name);

  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  const hours = ["Mon–Tue 10:00 AM–6:30 PM", "Sat 6:00 PM–12:00 AM"];
  await expectTexts(tid(page, "confirm-details"), ["Rowe Pianos", "We tune and repair pianos.", "Tuning", "Repairs", "(Tokyo)", ...hours]);
  await expect(tid(page, "confirm-details")).not.toContainText("Tuning, Repairs");
  await expect(page.getByText("Reminder: your appointment with Rowe Pianos")).toBeVisible();
  await expectTexts(tid(page, "preview-hours"), ["Bookable hours", ...hours]);
  await expectTids(page, { "preview-stages": "In conversation" }, true);
  await expect(page.getByText("The page starts off line. You take it live from Setup.")).toBeVisible();
  await expect(page.getByText(/^These replace what Settings holds\./)).toBeVisible();
  await expect(page.getByText("If a booking page is live already, customers see the new business name there at once.")).toBeVisible();
  await expectNoOverflow(page);
  await shot(page, "setup-details-confirm", info.project.name);

  await clickBtn(page, "Change the details");
  await expectValues(page, { ...DETAILS, "Saturday closes": "00:00" });
  await clickBtn(page, "Check the result");
  await clickBtn(page, "Set up my business");
  await expectStatus(page, "Set up with General business.");
  await expect(h1(page, "This week")).toBeVisible();
  await expect(page.getByText("Rowe Pianos").filter({ visible: true }).first()).toBeVisible();
  await expectGone(setupLine(page));

  await openAccountItem(page, "Setup");
  await expectTids(page, {
    "applied-template": "General business", "applied-page": "Off line", "google-not-connected": "Google Calendar is not connected yet",
  }, true);
  await expect(tid(page, "applied-template")).toContainText("(Tokyo)");
  await expect(page.getByRole("main").getByText("Sending stays off until you approve the wording.")).toBeVisible();
  await lnk(page.getByRole("main"), "Connections").first().click();
  await expect(tid(page, "recommended-google_calendar")).toHaveText("Recommended for General business");
  await openAccountItem(page, "Settings");
  await expectValues(page, { Description: DETAILS["What it does"], Services: DETAILS.Services, "Tuesday closes": "18:30" });
});

test("the details screen names what is missing and keeps what was typed", async ({ page }) => {
  await openDetails(page);
  await page.getByLabel("Business name").fill("");
  await clickBtn(page, "Check the result");
  await expectInvalid(page.getByLabel("Business name"), /^Enter your business name/, true);
  await expectAlert(page.getByRole("main"), "Some details need another look.");
  await expect(page.getByText("Turn on at least one day and give it its times.")).toBeVisible();
  await fillDetails(page);
  await page.getByLabel("Monday closes").fill("10:20");
  await clickBtn(page, "Check the result");
  await expect(page.getByText(/^Check Monday\. An open day needs/)).toBeVisible();
  await expectInvalid(page.getByLabel("Monday opens"));
  await page.getByLabel("Monday closes").fill("18:30");
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeVisible();
  // The same name as before changes nothing on a booking page.
  await clickBtn(page, "Change the details");
  await page.getByLabel("Business name").fill(DEMO_BUSINESS);
  await clickBtn(page, "Check the result");
  await expect(page.getByText(/^These replace what Settings holds\./)).toBeVisible();
  await expectGone(page.getByText(/^If a booking page is live already/));
});

test("the phone's own Back goes one step back and keeps what was typed (IT-7)", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await page.goBack();
  await expect(h1(page, "About your business")).toBeFocused();
  await expectValues(page, { ...DETAILS, "Monday closes": "18:30" });
  // The times typed last still count after the confirm step, also when their day is turned off.
  await sw(page, "Open on Monday").click();
  await sw(page, "Open on Tuesday").click();
  await expectValues(page, { "Tuesday opens": "10:00", "Tuesday closes": "18:30" });
  // What was checked is no longer what is typed, so Forward does not offer to confirm it.
  await page.goForward();
  await expect(page).toHaveURL(/\/setup\?template=general$/);
  await expect(h1(page, "About your business")).toBeVisible();

  await clickBtn(page, "All templates");
  await expect(btn(tid(page, "template-general"), "Enter your details")).toBeFocused();
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await expectValues(page, { ...DETAILS, "Tuesday closes": "18:30" });
  await clickBtn(page, "Check the result");
  await clickBtn(page, "Change the details");
  await expect(h1(page, "About your business")).toBeFocused();
  await page.goBack();
  await expect(h1(page, "Setup")).toBeVisible();
});

test("a long look at another page loses nothing that was typed", async ({ page }) => {
  await page.clock.install();
  await openDetails(page);
  await fillDetails(page);
  await navTo(page, "Customers");
  await page.clock.fastForward("10:00");
  await page.goBack();
  await expect(h1(page, "About your business")).toBeVisible();
  await expectValues(page, { ...DETAILS, "Monday closes": "18:30" });
});

test("without a signal the owner reads why at once, and an old reason does not come back", async ({ page, context }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await context.setOffline(true);
  await page.evaluate(() => { window.__zsDemo!.setOffline(true); });
  await clickBtn(page, "Set up my business");
  await expectAlert(page.getByRole("main"), "You look offline", true); // The request never left, so nothing is in doubt.
  await context.setOffline(false);
  await page.evaluate(() => { window.__zsDemo!.setOffline(false); });
  await page.goBack();
  await expect(h1(page, "About your business")).toBeVisible();
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeVisible();
  await expectGone(page.getByRole("main").getByRole("alert"));
  await clickBtn(page, "Change the details");
  await expect(h1(page, "About your business")).toBeVisible();
  await expectGone(page.getByRole("main").getByRole("alert"));
});

const ELSEWHERE = "You signed in to another company in another tab. Setup can't go on in this tab until you reload the page.Reload the page";
const signInTo = (page: Page, tenantId: string) => page.evaluate((id) => { window.__zsDemo!.signInElsewhere(id); }, tenantId);
/** The setup that was written, or the one asked for here when there was none. */
const writtenOr = (page: Page, id: "crafts") => page.evaluate((t) => window.__zsDemo!.applyTemplateElsewhere(t).templateId, id);
for (const [id, press] of [["general", "Set up my business"], ["fitness", "Set up with this template"]] as const) {
  test(`a tab that is left open does not save ${id} into the company of another tab`, async ({ page }) => {
    await openDetails(page);
    if (id === "general") { await fillDetails(page); await clickBtn(page, "Check the result"); } else {
      await clickBtn(page, "All templates");
      await clickBtn(tid(page, `template-${id}`), "See the full preview");
    }
    await signInTo(page, "another-company");
    await clickBtn(page, press);
    await expectAlert(page.getByRole("main"), ELSEWHERE);
    // Signed in to this company again, the tab can still hold what it read from the other one.
    await signInTo(page, DEMO_TENANT_ID);
    await clickBtn(page, press);
    await expect(btn(page, press)).toHaveAttribute("aria-busy", "false");
    await expectAlert(page.getByRole("main"), ELSEWHERE);
    expect(await writtenOr(page, "crafts")).toBe("crafts");
    await Promise.all([page.waitForEvent("load"), clickBtn(page, "Reload the page")]);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectGone(page.getByRole("main").getByRole("alert"));
  });
}

test("a sign-in to another company after a lost answer keeps the doubt, and reads nothing from there", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.loseNextResponse({ signInTo: "another-company" }); });
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-unsure")).toBeVisible();
  await expect(page.getByRole("main").getByRole("alert").first()).toHaveText(ELSEWHERE);
  // A read of the setup would replace this step.
  await page.waitForTimeout(500);
  await expect(h1(page, "Check and confirm")).toBeVisible();
  expect(await writtenOr(page, "crafts")).toBe("general");
});

test("saved details that cannot all be read are never replaced (BP-10)", async ({ page }) => {
  await openPage(page, "/setup", "Setup");
  await page.evaluate(() => { window.__zsDemo!.hideFacts(); });
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await expectAlert(page.getByRole("main"), "This page can't show all of your saved business details, and setup would replace them.", true);
  await expectGone(btn(page, "Check the result"), page.getByLabel("Business name"));

  // They can also change into that while the form is open.
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." }); window.__zsDemo!.hideFacts(); });
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-hidden")).toContainText("this page can't show all of them. Nothing is set up yet.");
  await expectGone(btn(page, "Set up my business"));
  await clickBtn(page, "Change the details");
  await expectValues(page, DETAILS);
  await expectGone(page.getByText(/^Saved now:/));
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await expect(tid(page, "details-hidden")).toBeVisible();
  await expectGone(btn(page, "Set up my business"));
});

test("pressing again after a lost answer ends with the new name and the new calendar", async ({ page }) => {
  await openPage(page, "/calendar", "Calendar");
  await openAccountItem(page, "Setup");
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.loseNextResponse({ goOffline: true }); });
  await clickBtn(page, "Set up my business");
  // Wherever the owner goes from here, the doubt stays until an answer comes.
  const unsure = tid(page, "details-unsure");
  await expect(unsure).toHaveText("We don't know if your business was set up, because the connection dropped. " +
    "Confirm again or reload the page to find out.");
  await expect.poll(() => clearOfTabBar(page, unsure)).toBe(true);
  await clickBtn(page, "Change the details");
  await expect(h1(page, "About your business")).toBeFocused();
  await expect(unsure).toBeVisible();
  await navTo(page, "Customers");
  await page.goBack();
  await expect(unsure).toBeVisible();
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await expect(h1(page, "Check and confirm")).toBeInViewport({ ratio: 1 });
  await expect(unsure).toBeVisible();
  await clickBtn(page, "Set up my business"); // Still without a signal. That says nothing about the first try.
  await expect(btn(page, "Set up my business")).toHaveAttribute("aria-busy", "false");
  await expect(unsure).toBeVisible();
  // The press follows at once, before a read in the background finds the new setup.
  await btn(page, "Set up my business").evaluate((button: HTMLElement) => { window.__zsDemo!.setOffline(false); button.click(); });
  await expectStatus(page, "This business was already set up with General business.");
  await expectTids(page, { "applied-template": "General business" }, true);
  await expect(page.getByText("Rowe Pianos").filter({ visible: true }).first()).toBeVisible();
  await navTo(page, "Calendar");
  await expect(page.getByRole("main").getByText("Appointment", { exact: true }).first()).toBeAttached();
});

test("an owner whose details were not saved is told so", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.applyTemplateElsewhere("jewelry", "Europe/London"); });
  await clickBtn(page, "Set up my business");
  await expectStatus(page, "This business was set up with another template while you were here. " +
    "Your details were not saved. You can enter them in Settings.");
  await expectTids(page, { "applied-template": "Jewelry: custom and bridal" }, true);
});

test("an owner learns that the business was set up with other details", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => {
    const times = { open: "09:00", close: "17:00" };
    window.__zsDemo!.applyTemplateElsewhere("general", "Europe/London", { expectedRevision: 1, displayName: "Rowe & Daughters",
      description: "We sell pianos.", services: ["Sales"], hours: { mon: times, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null } });
  });
  await clickBtn(page, "Set up my business");
  await expectStatus(page, "This business is already set up with other details. You can change them in Settings.");
  await expectTids(page, { "applied-template": "General business" }, true);
  await expect(page.getByText("Rowe & Daughters").filter({ visible: true }).first()).toBeVisible();
  await openAccountItem(page, "Settings");
  await expectValues(page, { Description: "We sell pianos.", Services: "Sales" });
});

test("a business that is set up is said to be, also when the new setup cannot be read", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.applyTemplateElsewhere("jewelry", "Europe/London"); });
  await onRefusal(page, "lose the signal");
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-done")).toHaveText("This business is set up. Reload the page to see it.");
  await expectGone(btn(page, "Set up my business"));
});

test("the form opens while another template is being set up, and does not claim that setup", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await clickBtn(page, "Change the details");
  await expect(h1(page, "About your business")).toBeFocused();
  await page.goBack();
  await clickBtn(tid(page, "template-jewelry"), "See the full preview");
  await page.evaluate(() => { window.__zsDemo!.delayNextWrite(3000); });
  await clickBtn(page, "Set up with this template");
  await expect(btn(page, "Set up with this template")).toHaveAttribute("aria-busy", "true");
  await page.goBack();
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await expect(h1(page, "About your business")).toBeFocused();
  await expectValues(page, DETAILS);
  await expectTids(page, { "applied-template": "Jewelry: custom and bridal" }, true);
});

test("a double tap moves one step only, and never confirms a result the owner has not seen", async ({ page }) => {
  const tapTwice = async (name: string) => {
    await btn(page, name).click({ trial: true }); // Scrolls to it and waits until it can be pressed.
    const box = (await btn(page, name).boundingBox())!, [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.click(x, y);
    await page.waitForTimeout(120); // The time between two taps of a finger.
    await page.mouse.click(x, y);
    await page.waitForTimeout(600);
  };
  // At this height "Set up my business" takes the place of "Check the result".
  await page.setViewportSize({ width: 1440, height: 1200 });
  await openDetails(page);
  await fillDetails(page);
  await tapTwice("Check the result");
  await expect(h1(page, "Check and confirm")).toBeVisible();
  await expect(btn(page, "Set up my business")).toBeEnabled();
  // "All templates" takes the place of "Change the details".
  await tapTwice("Change the details");
  await expect(h1(page, "About your business")).toBeVisible();
  await expect(page).toHaveURL(/\?template=general$/);
  await clickBtn(page, "All templates");
  await expect(h1(page, "Setup")).toBeVisible();
});

test("a refresh in the background does not hide what another owner saved", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await page.evaluate(async () => {
    window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." });
    await window.__zsQueryClient!.invalidateQueries();
  });
  await clickBtn(page, "Check the result");
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "saved-description")).toHaveText("Saved now: We sell pianos.");
  await expect(tid(page, "details-changed")).toBeVisible();
  await navTo(page, "Home", "This week"); // Not a reload, which would reset the demo.
  await expect(setupLine(page)).toBeVisible();
});

test("the confirm step stays when the changed details cannot be loaded, also the second time", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We rent pianos." }); });
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-changed")).toBeVisible();
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." }); });
  await onRefusal(page, "lose the signal");
  await clickBtn(page, "Set up my business");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "The business details were saved again since you started, and we couldn't load them. Nothing is set up yet. Try again.");
  await expect(h1(page, "Check and confirm")).toBeVisible();
});

test("a phone that is offline by then does not wait for a signal to read the changed details", async ({ page, context }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." }); });
  await context.setOffline(true); // Only the browser. The demo still answers.
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "saved-description")).toHaveText("Saved now: We sell pianos.");
  await context.setOffline(false);
});

test("a lost answer after changed details does not say that nothing is set up", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." }); });
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-changed")).toBeVisible();
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await expectGone(page.getByRole("main").getByRole("alert"));
  await page.evaluate(() => { window.__zsDemo!.loseNextResponse({ goOffline: true }); });
  await clickBtn(page, "Set up my business");
  await expect(tid(page, "details-unsure")).toBeVisible();
  await clickBtn(page, "Change the details");
  await expect(h1(page, "About your business")).toBeVisible();
  await expect(tid(page, "details-unsure")).toBeVisible();
  await expectGone(page.getByText("Nothing is set up yet"), tid(page, "saved-description"));
});

test("a change saved elsewhere is shown before the owner confirms again (IT-7)", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => { window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." }); });
  await clickBtn(page, "Set up my business");
  await expect(h1(page, "About your business")).toBeVisible();
  await expect(tid(page, "details-changed")).toContainText("Nothing is set up yet, and what you typed is kept.");
  await expect(page).toHaveURL(/\?template=general$/);
  await expect(tid(page, "details-changed")).toBeInViewport({ ratio: 1 });
  await expectValues(page, DETAILS);
  await expect(tid(page, "saved-description")).toHaveText("Saved now: We sell pianos.");
  await clickBtn(page, "Check the result");
  await clickBtn(page, "Set up my business");
  await expectStatus(page, "Set up with General business.");
});

test("details that changed while the owner looked at another page are shown when they come back", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => {
    window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." });
    window.__zsDemo!.delayNextWrite(1000);
  });
  await onRefusal(page, "leave");
  await clickBtn(page, "Set up my business");
  await expect(btn(page, "Change the details")).toBeDisabled();
  await expect(h1(page, "Customers")).toBeVisible();
  await expect(tid(page, "toast")).toHaveText("Nothing was set up, because the business details were saved again meanwhile. Open Setup and check them.");
  await openAccountItem(page, "Setup");
  await clickBtn(tid(page, "template-general"), "Enter your details");
  await expect(tid(page, "details-changed")).toBeVisible();
  await expect(tid(page, "saved-description")).toHaveText("Saved now: We sell pianos.");
  await expectValues(page, DETAILS);
});

test("a form that is open again before the answer comes shows the changed details", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => {
    window.__zsDemo!.editBusinessElsewhere({ description: "We sell pianos." });
    window.__zsDemo!.delayNextWrite(2500);
  });
  await clickBtn(page, "Set up my business");
  await navTo(page, "Customers");
  await page.goBack();
  await expect(btn(page, "Set up my business")).toHaveAttribute("aria-busy", "true");
  await expect(tid(page, "details-changed")).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveURL(/\?template=general$/);
  await expectValues(page, DETAILS);
});

test("the longest business name fits the confirm step and Home", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await page.getByLabel("Business name").fill("W".repeat(120));
  await clickBtn(page, "Check the result");
  await expect(h1(page, "Check and confirm")).toBeFocused();
  await expectNoOverflow(page);
  await clickBtn(page, "Set up my business");
  await expect(h1(page, "This week")).toBeVisible();
  await expectNoOverflow(page);
});

test("signing out drops what was typed", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(h1(page, "You are signed out")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__zsQueryClient!.getQueryCache().getAll()
    .filter((query) => JSON.stringify(query.queryKey).includes("setupDraft")).length)).toBe(0);
});

test("Back while the form is being saved keeps it and says why it failed", async ({ page }) => {
  await openDetails(page);
  await fillDetails(page);
  await clickBtn(page, "Check the result");
  await page.evaluate(() => {
    window.__zsDemo!.delayNextWrite(800);
    window.__zsDemo!.loseNextResponse({ goOffline: true });
  });
  await clickBtn(page, "Set up my business");
  await page.goBack();
  await expect(page).toHaveURL(/\?template=general$/);
  await expect(h1(page, "Check and confirm")).toBeVisible();
  await expect(h1(page, "About your business")).toBeVisible();
  await expect(tid(page, "details-unsure")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("main").getByRole("alert").first()).toBeInViewport({ ratio: 1 }); // The reason stands above it.
  await expectValues(page, DETAILS);
});

const openPreview = async (page: Page) => {
  await clickBtn(tid(page, "template-jewelry"), "See the full preview");
  await expect(h1(page, "Jewelry: custom and bridal")).toBeFocused();
};
const ALREADY = "This business was already set up with Jewelry: custom and bridal.";

test("the phone's own Back goes one step back, to the template that was open", async ({ page }) => {
  await openPage(page, "/setup?template=jewelry", "Jewelry: custom and bridal"); // Nothing comes before it in the history.
  await clickBtn(page, "All templates");
  await expect(h1(page, "Setup")).toBeVisible();
  await expect(page).toHaveURL(/\/setup$/);
  const open = btn(tid(page, "template-jewelry"), "See the full preview");
  await open.evaluate((node: HTMLElement) => { node.click(); node.click(); }); // A double tap adds one step.
  await expect(h1(page, "Jewelry: custom and bridal")).toBeFocused();
  await expect(page).toHaveURL(/\/setup\?template=jewelry$/);
  await page.goBack();
  await expect(open).toBeFocused();
  await page.goForward();
  await expect(h1(page, "Jewelry: custom and bridal")).toBeFocused();
  await btn(page, "All templates").evaluate((node: HTMLElement) => { node.click(); node.click(); }); // It leaves one step.
  await expect(open).toBeFocused();
  await expect(page).toHaveURL(/\/setup$/);
});

test("an owner who moves on while the setup runs stays there and hears that it is done", async ({ page }) => {
  await openPage(page, "/setup", "Setup");
  await openPreview(page);
  await page.evaluate(() => { window.__zsDemo!.delayNextWrite(1500); });
  await clickBtn(page, "Set up with this template");
  await page.goBack();
  await expect(h1(page, "Setup")).toBeVisible();
  await page.goForward(); // The preview is new, but it knows that a setup runs.
  await expect(btn(page, "Set up with this template")).toHaveAttribute("aria-busy", "true");
  await navTo(page, "Calendar");
  await expectStatus(page, "Set up with Jewelry: custom and bridal.");
  await expect(h1(page, "Calendar")).toBeVisible();
  await expect(page.getByRole("main").getByText("Consultation", { exact: true }).first()).toBeAttached();
});

test("Back while the setup runs does not hide that it failed", async ({ page }) => {
  await openPage(page, "/setup", "Setup");
  await openPreview(page);
  await page.evaluate(() => {
    window.__zsDemo!.delayNextWrite(800);
    window.__zsDemo!.loseNextResponse({ goOffline: true });
  });
  await clickBtn(page, "Set up with this template");
  await page.goBack();
  await expect(h1(page, "Setup")).toBeVisible();
  // Its screen is gone, so a toast says it.
  await expect(tid(page, "toast")).toHaveAttribute("data-tone", "danger");
  await expect(tid(page, "toast")).toContainText("Open Setup to see if it went through.");
});

test("without a signal the owner reads why, and can press again", async ({ page, context }) => {
  await openPage(page, "/setup", "Setup");
  await openPreview(page);
  await page.evaluate(() => { window.__zsDemo!.loseNextResponse({ goOffline: true }); });
  await context.setOffline(true);
  await clickBtn(page, "Set up with this template");
  await expectAlert(page.getByRole("main"), "You look offline", true);
  await context.setOffline(false);
  await page.evaluate(() => { window.__zsDemo!.setOffline(false); });
  await clickBtn(page, "Set up with this template");
  await expectStatus(page, ALREADY);
  await expectTids(page, { "applied-template": "Jewelry: custom and bridal" }, true);
});

test("a lost answer is asked for again, and every page shows the new setup", async ({ page }) => {
  const openCustomer = async () => {
    await navTo(page, "Customers");
    await lnk(page.getByRole("main"), /Marguerite Okafor/).first().click();
    await expect(h1(page, "Marguerite Okafor")).toBeVisible();
    await expect(btn(page, "New deal")).toBeEnabled();
  };
  // Both pages keep what they read before the setup, so they need the new calendar and pipeline.
  await openPage(page, "/calendar", "Calendar");
  await openCustomer();
  await openAccountItem(page, "Setup");
  await openPreview(page);
  await page.evaluate(() => { window.__zsDemo!.loseNextResponse(); });
  await clickBtn(page, "Set up with this template");
  await expect(h1(page, "This week")).toBeVisible();
  await expect(tid(page, "toast")).toHaveText(["Set up with Jewelry: custom and bridal."]);
  await expectGone(setupLine(page));
  await navTo(page, "Calendar");
  await expect(page.getByRole("main").getByText("Consultation", { exact: true }).first()).toBeAttached();
  await openCustomer();
});

test("an owner learns that another template was set up meanwhile", async ({ page }) => {
  await openPage(page, "/setup", "Setup");
  await openPreview(page);
  await page.evaluate(() => { window.__zsDemo!.applyTemplateElsewhere("crafts", "Europe/London"); });
  await clickBtn(page, "Set up with this template");
  await expectStatus(page, "This business already has a setup. It cannot be changed here.");
  await expectTids(page, { "applied-template": "Ceramics and crafts: commissions" }, true);
});

test("an owner takes the new booking page live and off line again (IT-11)", async ({ page }, info) => {
  await setUpElsewhere(page, "jewelry");
  await openAccountItem(page, "Setup");
  const card = tid(page, "applied-page");
  const toggle = card.getByRole("switch", { name: "Take the booking page live" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expectStatus(page, "Your booking page is live.");
  await expect(toggle).toBeChecked();
  await expect(card).toContainText("Live");
  await expect(lnk(card, "Open booking page")).toHaveAttribute("href", /\/book\/zsb1_/);
  await shot(page, "setup-applied", info.project.name);
  await toggle.click();
  await expectStatus(page, "Your booking page is off line.");
  await expect(toggle).not.toBeChecked();
});

test("staff see the templates read-only, and Home tells them their owner hasn't finished", async ({ page }) => {
  await openPage(page, "/", "This week");
  await actAs(page, "staff");
  await expect(setupLine(page)).toHaveText("Your owner hasn't finished setup yet.");
  await expectGone(setupLine(page).getByRole("link"));
  await openAccountMenu(page);
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await expectGone(page.getByRole("menuitem", { name: "Setup" }));
  await page.keyboard.press("Escape");
  await actAs(page, "owner");
  await openAccountItem(page, "Setup");
  await expect(btn(page, "See the full preview")).toHaveCount(4);
  await actAs(page, "staff");
  await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(5);
  await expectGone(btn(page, "See the full preview"));
  await actAs(page, "owner");
  await openPreview(page);
  await actAs(page, "staff"); // The address still names the template.
  await expect(h1(page, "Setup")).toBeVisible();
});

test("staff see what was set up but cannot take the page live", async ({ page }, info) => {
  await setUpElsewhere(page, "fitness");
  await openAccountItem(page, "Setup");
  await actAs(page, "staff");
  const toggle = page.getByRole("switch", { name: "Take the booking page live" });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAccessibleDescription(/Only an owner can take the booking page live or off line\.$/);
  await expectTids(page, { "applied-template": "Gym or personal trainer", "applied-page": "Book a free intro" }, true);
  await expectGone(lnk(page, "Open booking page"));
  await actAs(page, "owner");
  await toggle.click();
  await expectStatus(page, "Your booking page is live.");
  await actAs(page, "staff");
  await expect(lnk(tid(page, "applied-page"), "Open booking page")).toHaveAttribute("href", /\/book\/zsb1_/);
  await shot(page, "setup-staff", info.project.name);
  await navTo(page, "Home", "This week");
  await expectGone(setupLine(page));
});

test("New deal on a customer's page goes into the template's first open stage (IT-10)", async ({ page }, info) => {
  await setUpElsewhere(page, "agency");
  await navTo(page, "Customers");
  await page.getByLabel("Search customers").fill("okafor");
  await lnk(page.getByRole("main"), /Marguerite Okafor/).first().click();
  await expect(h1(page, "Marguerite Okafor")).toBeVisible();
  const deals = page.locator('[aria-labelledby="deals-title"]');
  const dialog = dlg(page, "New deal");
  await clickBtn(page, "New deal");
  await dialog.getByLabel("Title").fill("Never added");
  await clickBtn(dialog, "Cancel");
  await expectHidden(dialog);
  await expectGone(deals.getByRole("listitem").filter({ hasText: "Never added" }));
  await clickBtn(page, "New deal");
  await fillLabels(dialog, { Title: "AI audit", "Value (optional)": "4800" });
  await clickBtn(dialog, "Add deal");
  await expectHidden(dialog);
  await expectStatus(page, "Added the deal AI audit.");
  await expect(deals.getByRole("listitem").filter({ hasText: "AI audit" })).toContainText("Lead");
  await shot(page, "setup-new-deal", info.project.name);
});
