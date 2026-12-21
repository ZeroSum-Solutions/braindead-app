import { expect, test } from "@playwright/test";
import {
  bookFirstSlot, clickBtn, clickLnk, dealCard, dlg, expectAddAndDuplicateCustomer, expectBookingConflict, expectDealMoveConflict,
  expectDialogInset, expectDisabled, expectGone, expectIdle, expectStatus, expectVisible, lnk, mainNav, navTo,
  openAccountItem, openPage, openPipeline, region, shot, tid,
} from "./helpers";

test("navigates all six areas and the account pages", async ({ page }, info) => {
  await openPage(page, "/", "This week");
  await expectVisible(
    page.getByText("Revenue this week"), region(page, "Wallet"), page.getByRole("heading", { name: "Next appointments" }),
  );
  await shot(page, "01-home", info.project.name);
  for (const [link, heading, file] of [
    ["Inbox", "Inbox", "02-inbox"], ["Calendar", "Calendar", "03-calendar"], ["Customers", "Customers", "04-customers"],
    ["Site", "Site", "05-site"], ["Agents", "Agents", "06-agents"], ["Home", "This week", null],
  ] as const) {
    await navTo(page, link, heading);
    await expect(lnk(mainNav(page), link)).toHaveAttribute("aria-current", "page");
    if (file) await shot(page, file, info.project.name);
  }
  await navTo(page, "Calendar"); await clickBtn(page, "Week", true);
  await expect(page.getByRole("heading", { name: /^Week of/ })).toBeVisible();
  await shot(page, "03-calendar-week", info.project.name);
  await clickBtn(page, "Day", true);
  for (let s = 0; s < 7 && (await region(page, "Booked").getByRole("listitem").count()) === 0; s += 1) {
    await clickBtn(page, "Next day"); await expectIdle(page);
  }
  await shot(page, "03-calendar-day", info.project.name);
  await navTo(page, "Inbox"); await clickLnk(page, /Noor Haddad/);
  await expect(page.getByRole("heading", { name: "Noor Haddad" })).toBeVisible();
  await shot(page, "07-inbox-thread", info.project.name);
  await navTo(page, "Customers"); await clickLnk(page, "Pipeline");
  await expect(page.getByRole("heading", { name: "Pipeline" })).toBeAttached();
  await shot(page, "08-pipeline", info.project.name);
  await navTo(page, "Site"); await clickBtn(page, "Edit site");
  await expect(dlg(page, "Edit site")).toBeVisible(); await expectDialogInset(page);
  await shot(page, "09-site-editor", info.project.name); await page.keyboard.press("Escape");
  await openAccountItem(page, "Settings"); await shot(page, "10-settings", info.project.name);
  await openAccountItem(page, "Connections"); await expectVisible(tid(page, "gcal-card"), tid(page, "shopify-card"));
  await shot(page, "11-connections", info.project.name);
  await openAccountItem(page, "Plan"); await shot(page, "12-plan", info.project.name);
});

test("books a slot, then shows a plain conflict when the time was just taken", async ({ page }, info) => {
  await page.goto("/calendar"); await bookFirstSlot(page);
  await expectBookingConflict(
    page, (r, s) => page.evaluate(([res, start]) => window.__zsDemo!.bookAsSomeoneElse(res, start), [r, s] as const),
    "13-booking-conflict", info.project.name,
  );
});

test("adds a customer, then finds the existing record for a duplicate email", async ({ page }, info) => {
  await expectAddAndDuplicateCustomer(page, {
    name: "Lior Benzaquen", email: "lior.benzaquen@example.com", phone: "+1 646 555 0177", search: "benzaq",
    dupName: "M. Okafor", dupEmail: "Marguerite.Okafor@example.com", existingName: "Marguerite Okafor",
    existingText: "Already a customer. This is their existing record", project: info.project.name, checkInset: true,
  });
});

test("moves a deal, and reloads when someone else changed it", async ({ page }, info) => {
  const phone = info.project.name === "phone";
  await openPipeline(page, phone, "Design");
  await dealCard(page, "Custom engagement ring, 2 ct oval").getByRole("combobox").selectOption({ label: "Deposit" });
  await expectStatus(page, "Moved to Deposit.");
  await expectDealMoveConflict(page, {
    title: "Sapphire pendant redesign", from: "Deposit", to: "Delivered", phone, project: info.project.name, checkValue: true,
    conflict: async (card) => {
      const id = await card.getAttribute("data-deal-id");
      await page.evaluate((dealId) => window.__zsDemo!.editDealElsewhere(dealId!), id);
    },
  });
});

test("shows the demo plan, with billing off and the reason on screen (plans.md PL-7)", async ({ page }, info) => {
  await page.goto("/"); await openAccountItem(page, "Plan");
  await expectVisible(page.getByText("Studio plan"), page.getByText("Trial", { exact: true }));
  await expectDisabled(page, ["Manage billing"], /Billing is not available here yet/);
  await expect(page.getByRole("main")).not.toContainText(/refund|export/i);
  await shot(page, "16-plan", info.project.name);
});

test("shows the pipeline setup states, and switches between several pipelines", async ({ page }) => {
  const id = (n: number) => `2a4c6e80-1b3d-4f5a-9c7e-${String(n).padStart(12, "0")}`;
  const setPipelines = (pipelines: unknown[]) => page.evaluate(async (next) => {
    window.__zsDemo!.setPipelines(next as never); await window.__zsQueryClient!.invalidateQueries();
  }, pipelines);
  await openPipeline(page, false);
  await expect(page.locator("[data-deal-id]").first()).toBeVisible();
  const board = page.getByRole("main");
  await setPipelines([]);
  await expect(board.getByText("No pipeline yet")).toBeVisible(); await expectGone(page.locator("[data-deal-id]"));
  await setPipelines([{ id: id(1), name: "Sales", stages: [] }]);
  await expect(board.getByText("Sales has no stages yet")).toBeVisible();
  await expectGone(page.getByRole("combobox", { name: "Pipeline", exact: true }));
  await setPipelines([
    { id: id(1), name: "Sales", stages: [{ id: id(11), name: "Inquiry", position: 0 }] },
    { id: id(2), name: "Repairs", stages: [{ id: id(21), name: "Received", position: 0 }, { id: id(22), name: "Returned", position: 1 }] },
  ]);
  const choice = page.getByRole("combobox", { name: "Pipeline", exact: true });
  await expect(choice).toHaveValue(id(1)); await expect(page.locator('[data-stage="Inquiry"]')).toBeAttached();
  await choice.selectOption({ label: "Repairs" });
  await expect(page.locator('[data-stage="Received"]')).toBeAttached();
  await expect(page.locator('[data-stage="Returned"]')).toBeAttached();
  await expectGone(page.locator('[data-stage="Inquiry"]'));
});
