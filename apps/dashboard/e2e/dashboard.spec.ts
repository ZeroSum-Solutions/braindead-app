import { expect, test } from "@playwright/test";
import {
  dealCard, dlg, expectDialogInset, expectFetched, expectIdle, h1, mainNav, navTo, openAccountItem,
  openAddCustomer, openBookingOnFirstOpenDay, openPage, openPipeline, region, shot, statusText, tid, viewportShot,
} from "./helpers";

test("navigates all six areas and the account pages", async ({ page }, info) => {
  await openPage(page, "/", "This week");
  await expect(page.getByText("Revenue this week")).toBeVisible();
  await expect(region(page, "Wallet")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Next appointments" })).toBeVisible();
  await shot(page, "01-home", info.project.name);

  for (const [link, heading, file] of [
    ["Inbox", "Inbox", "02-inbox"], ["Calendar", "Calendar", "03-calendar"], ["Customers", "Customers", "04-customers"],
    ["Site", "Site", "05-site"], ["Agents", "Agents", "06-agents"], ["Home", "This week", null],
  ] as const) {
    await navTo(page, link, heading);
    await expect(mainNav(page).getByRole("link", { name: link })).toHaveAttribute("aria-current", "page");
    if (file) await shot(page, file, info.project.name);
  }

  await navTo(page, "Calendar");
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^Week of/ })).toBeVisible();
  await shot(page, "03-calendar-week", info.project.name);
  await page.getByRole("button", { name: "Day", exact: true }).click();
  for (let s = 0; s < 7 && (await region(page, "Booked").getByRole("listitem").count()) === 0; s += 1) {
    await page.getByRole("button", { name: "Next day" }).click();
    await expectIdle(page);
  }
  await shot(page, "03-calendar-day", info.project.name);

  await navTo(page, "Inbox");
  await page.getByRole("link", { name: /Noor Haddad/ }).click();
  await expect(page.getByRole("heading", { name: "Noor Haddad" })).toBeVisible();
  await shot(page, "07-inbox-thread", info.project.name);

  await navTo(page, "Customers");
  await page.getByRole("link", { name: "Pipeline" }).click();
  await expect(page.getByRole("heading", { name: "Pipeline" })).toBeAttached();
  await shot(page, "08-pipeline", info.project.name);

  await navTo(page, "Site");
  await page.getByRole("button", { name: "Edit site" }).click();
  await expect(dlg(page, "Edit site")).toBeVisible();
  await expectDialogInset(page);
  await shot(page, "09-site-editor", info.project.name);
  await page.keyboard.press("Escape");

  await openAccountItem(page, "Settings");
  await shot(page, "10-settings", info.project.name);
  await openAccountItem(page, "Connections");
  await expect(tid(page, "gcal-card")).toBeVisible();
  await expect(tid(page, "shopify-card")).toBeVisible();
  await shot(page, "11-connections", info.project.name);
  await openAccountItem(page, "Plan");
  await shot(page, "12-plan", info.project.name);
});

test("books a slot, then shows a plain conflict when the time was just taken", async ({ page }, info) => {
  await page.goto("/calendar");
  const booking = await openBookingOnFirstOpenDay(page);
  const firstTime = (await booking.slots.first().textContent()) ?? "";
  await booking.slots.first().click();
  await booking.dialog.getByRole("button", { name: `Book ${firstTime}` }).click();
  await expect(statusText(page, /^Booked /)).toBeVisible();
  await expect(booking.dialog).toBeHidden();

  const { dialog, slots } = await openBookingOnFirstOpenDay(page);
  const target = slots.first();
  const [startsAt, resourceId, label] = [
    await target.getAttribute("data-starts-at"), await dialog.getAttribute("data-resource-id"), (await target.textContent()) ?? "",
  ];
  await target.click();
  await page.evaluate(([r, s]) => window.__zsDemo!.bookAsSomeoneElse(r!, s!), [resourceId, startsAt]);
  await dialog.getByRole("button", { name: `Book ${label}` }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That time was just taken. Pick another slot.");
  await expect(dialog.locator(`[data-starts-at="${startsAt}"]`)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Pick a time" })).toBeDisabled();
  await expectDialogInset(page);
  await viewportShot(page, "13-booking-conflict", info.project.name);
});

test("adds a customer, then finds the existing record for a duplicate email", async ({ page }, info) => {
  await page.goto("/customers");
  const dialog = await openAddCustomer(page, "Lior Benzaquen", "lior.benzaquen@example.com", "+1 646 555 0177");
  await expectDialogInset(page);
  await dialog.getByRole("button", { name: "Save customer" }).click();
  await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/);
  await expect(h1(page, "Lior Benzaquen")).toBeVisible();

  await page.getByRole("link", { name: "Customers" }).first().click();
  await page.getByLabel("Search customers").fill("benzaq");
  await expect(page.getByRole("link", { name: /Lior Benzaquen/ })).toBeVisible();

  await openAddCustomer(page, "M. Okafor", "Marguerite.Okafor@example.com");
  await dialog.getByRole("button", { name: "Save customer" }).click();
  await expect(page).toHaveURL(/existing=1/);
  await expect(page.getByText("Already a customer. This is their existing record")).toBeVisible();
  await expect(h1(page, "Marguerite Okafor")).toBeVisible();
  await shot(page, "14-duplicate-contact", info.project.name);
});

test("moves a deal, and reloads when someone else changed it", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  await openPipeline(page, phone, "Design");
  const ring = dealCard(page, "Custom engagement ring, 2 ct oval");
  await ring.getByRole("combobox").selectOption({ label: "Deposit" });
  await expect(statusText(page, "Moved to Deposit.")).toBeVisible();

  if (phone) await page.getByRole("button", { name: /^Deposit/ }).click();
  const pendant = dealCard(page, "Sapphire pendant redesign");
  await expect(pendant).toBeVisible();
  await expectFetched(page);
  const dealId = await pendant.getAttribute("data-deal-id");
  await page.evaluate((id) => window.__zsDemo!.editDealElsewhere(id!), dealId);
  await pendant.getByRole("combobox").selectOption({ label: "Delivered" });
  await expect(region(page, "Pipeline").getByRole("alert")).toHaveText("Someone changed Sapphire pendant redesign. Reloaded.");
  await expect(pendant.getByRole("combobox")).toHaveValue(/.+/);
  await expect(pendant.locator("option:checked")).toHaveText("Deposit");
  await viewportShot(page, "15-deal-conflict", info.project.name);

  await expectFetched(page);
  await pendant.getByRole("combobox").selectOption({ label: "Delivered" });
  await expect(statusText(page, "Moved to Delivered.")).toBeVisible();
});

test("shows the demo plan, with billing off and the reason on screen (plans.md PL-7)", async ({ page }, info) => {
  await page.goto("/");
  await openAccountItem(page, "Plan");
  await expect(page.getByText("Studio plan")).toBeVisible();
  await expect(page.getByText("Trial", { exact: true })).toBeVisible();
  const manage = page.getByRole("button", { name: "Manage billing" });
  await expect(manage).toBeDisabled();
  await expect(manage).toHaveAccessibleDescription(/Billing is not available here yet/);
  await expect(page.getByRole("main")).not.toContainText(/refund|export/i);
  await shot(page, "16-plan", info.project.name);
});

test("shows the pipeline setup states, and switches between several pipelines", async ({ page }) => {
  const id = (n: number) => `2a4c6e80-1b3d-4f5a-9c7e-${String(n).padStart(12, "0")}`;
  const setPipelines = (pipelines: unknown[]) => page.evaluate(async (next) => {
    window.__zsDemo!.setPipelines(next as never);
    await window.__zsQueryClient!.invalidateQueries();
  }, pipelines);
  await openPipeline(page, false);
  await expect(page.locator("[data-deal-id]").first()).toBeVisible();
  const board = page.getByRole("main");

  await setPipelines([]);
  await expect(board.getByText("No pipeline yet")).toBeVisible();
  await expect(page.locator("[data-deal-id]")).toHaveCount(0);

  await setPipelines([{ id: id(1), name: "Sales", stages: [] }]);
  await expect(board.getByText("Sales has no stages yet")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Pipeline", exact: true })).toHaveCount(0);

  await setPipelines([
    { id: id(1), name: "Sales", stages: [{ id: id(11), name: "Inquiry", position: 0 }] },
    { id: id(2), name: "Repairs", stages: [{ id: id(21), name: "Received", position: 0 }, { id: id(22), name: "Returned", position: 1 }] },
  ]);
  const choice = page.getByRole("combobox", { name: "Pipeline", exact: true });
  await expect(choice).toHaveValue(id(1));
  await expect(page.locator('[data-stage="Inquiry"]')).toBeAttached();
  await choice.selectOption({ label: "Repairs" });
  await expect(page.locator('[data-stage="Received"]')).toBeAttached();
  await expect(page.locator('[data-stage="Returned"]')).toBeAttached();
  await expect(page.locator('[data-stage="Inquiry"]')).toHaveCount(0);
});
