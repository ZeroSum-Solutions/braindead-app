import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, clickBtn, clickLnk, dlg, expectAlert, expectGone, expectHidden, expectStatus, expectTids, fillLabels, h1, lnk, navTo,
  openAccountItem, openAccountMenu, openPage, shot, tid,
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
    await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(4);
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
  await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(4);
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
