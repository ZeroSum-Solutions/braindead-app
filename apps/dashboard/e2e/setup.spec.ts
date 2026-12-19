import { expect, test, type Page } from "@playwright/test";
import { actAs, dlg, h1, navTo, openAccountItem, openAccountMenu, openPage, shot, statusText, tid } from "./helpers";

// industry-templates.md acceptance 6 on the demo adapter.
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
    await setupLine(page).getByRole("link", { name: "Choose a template" }).click();
    await expect(h1(page, "Setup")).toBeVisible();
    await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(4);
    if (t.id === "jewelry") await shot(page, "setup-templates", info.project.name);

    const card = tid(page, `template-${t.id}`);
    await expect(card).toContainText(t.page);
    await card.getByRole("button", { name: "See the full preview" }).click();
    await expect(h1(page, t.label)).toBeFocused();
    await expect(tid(page, "preview-stages")).toContainText(t.stage);
    await expect(tid(page, "preview-hours")).toContainText(t.hours);
    await expect(page.getByLabel("Time zone")).toHaveValue("Europe/London");
    if (t.id === "jewelry") await shot(page, "setup-preview", info.project.name);

    await page.getByRole("button", { name: "Set up with this template" }).click();
    await expect(statusText(page, `Set up with ${t.label}.`)).toBeVisible();
    await expect(h1(page, "This week")).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expect(setupLine(page)).toHaveCount(0);

    await openAccountItem(page, "Setup");
    await expect(tid(page, "applied-template")).toContainText(t.label);
    await expect(tid(page, "applied-template")).toContainText("(London)");
    await expect(tid(page, "applied-page")).toContainText("Off line");
    await expect(tid(page, "google-not-connected")).toContainText("Google Calendar is not connected yet");
    await expect(page.getByRole("main").getByText("Sending stays off until you approve the wording.").first()).toBeVisible();

    // IT-8: recommended connections appear first, in template order.
    await page.getByRole("main").getByRole("link", { name: "Connections" }).first().click();
    await expect(h1(page, "Connections")).toBeVisible();
    for (const id of t.connections) await expect(tid(page, `recommended-${id}`)).toHaveText(`Recommended for ${t.label}`);
    const order = await page.locator('[data-testid^="recommended-"]').evaluateAll((ns) => ns.map((n) => n.getAttribute("data-testid")));
    expect(order).toEqual(t.connections.map((id) => `recommended-${id}`));
  });
}

test("an owner takes the new booking page live and off line again (IT-11)", async ({ page }, info) => {
  await setUpElsewhere(page, "jewelry");
  await openAccountItem(page, "Setup");
  const card = tid(page, "applied-page");
  const toggle = card.getByRole("switch", { name: "Take the booking page live" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(statusText(page, "Your booking page is live.")).toBeVisible();
  await expect(toggle).toBeChecked();
  await expect(card).toContainText("Live");
  await expect(card.getByRole("link", { name: "Open booking page" })).toHaveAttribute("href", /\/book\/zsb1_/);
  await shot(page, "setup-applied", info.project.name);
  await toggle.click();
  await expect(statusText(page, "Your booking page is off line.")).toBeVisible();
  await expect(toggle).not.toBeChecked();
});

test("staff see the templates read-only, and Home tells them their owner hasn't finished", async ({ page }) => {
  await openPage(page, "/", "This week");
  await actAs(page, "staff");
  await expect(setupLine(page)).toHaveText("Your owner hasn't finished setup yet.");
  await expect(setupLine(page).getByRole("link")).toHaveCount(0);
  await openAccountMenu(page);
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Setup" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await actAs(page, "owner");
  await openAccountItem(page, "Setup");
  await expect(page.getByRole("button", { name: "See the full preview" })).toHaveCount(4);
  await actAs(page, "staff");
  await expect(page.getByRole("list", { name: "Templates" }).getByRole("listitem")).toHaveCount(4);
  await expect(page.getByRole("button", { name: "See the full preview" })).toHaveCount(0);
});

test("staff see what was set up but cannot take the page live", async ({ page }, info) => {
  await setUpElsewhere(page, "fitness");
  await openAccountItem(page, "Setup");
  await actAs(page, "staff");
  const toggle = page.getByRole("switch", { name: "Take the booking page live" });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAccessibleDescription(/Only an owner can take the booking page live or off line\.$/);
  await expect(tid(page, "applied-template")).toContainText("Gym or personal trainer");
  await expect(tid(page, "applied-page")).toContainText("Book a free intro");
  await expect(page.getByRole("link", { name: "Open booking page" })).toHaveCount(0);
  await actAs(page, "owner");
  await toggle.click();
  await expect(statusText(page, "Your booking page is live.")).toBeVisible();
  await actAs(page, "staff");
  await expect(tid(page, "applied-page").getByRole("link", { name: "Open booking page" })).toHaveAttribute("href", /\/book\/zsb1_/);
  await shot(page, "setup-staff", info.project.name);
  await navTo(page, "Home", "This week");
  await expect(setupLine(page)).toHaveCount(0);
});

test("New deal on a customer's page goes into the template's first open stage (IT-10)", async ({ page }, info) => {
  await setUpElsewhere(page, "agency");
  await navTo(page, "Customers");
  await page.getByLabel("Search customers").fill("okafor");
  await page.getByRole("main").getByRole("link", { name: /Marguerite Okafor/ }).first().click();
  await expect(h1(page, "Marguerite Okafor")).toBeVisible();
  const deals = page.locator('[aria-labelledby="deals-title"]');
  const dialog = dlg(page, "New deal");
  await page.getByRole("button", { name: "New deal" }).click();
  await dialog.getByLabel("Title").fill("Never added");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(deals.getByRole("listitem").filter({ hasText: "Never added" })).toHaveCount(0);
  await page.getByRole("button", { name: "New deal" }).click();
  await dialog.getByLabel("Title").fill("AI audit");
  await dialog.getByLabel("Value (optional)").fill("4800");
  await dialog.getByRole("button", { name: "Add deal" }).click();
  await expect(dialog).toBeHidden();
  await expect(statusText(page, "Added the deal AI audit.")).toBeVisible();
  await expect(deals.getByRole("listitem").filter({ hasText: "AI audit" })).toContainText("Lead");
  await shot(page, "setup-new-deal", info.project.name);
});
