import { randomUUID } from "node:crypto";
import type { Browser, Page, TestInfo } from "@playwright/test";
import { dealCard, dlg, expectFetched, findWebsiteBooking, navTo, region, shot, statusText, tid } from "../helpers";
import { LIVE } from "./env";
import { expect, signInThroughPage, STAFF_EMAIL, test } from "./fixtures";
import { bookingKey, bookPublicSlot, findDeal, LIVE_PREFIX, postAsOther } from "./helpers";

async function homeTiles(page: Page) {
  await page.goto("/");
  await expect(tid(tid(page, "tile-bookings"), "tile-value")).toHaveText(/^\d[\d,]*$/);
  const val = async (id: string, source?: string) => {
    const tile = tid(page, `tile-${id}`);
    const el = source ? tile.locator(`[data-source=${source}]`).locator("span.tabular") : tid(tile, "tile-value");
    return Number(((await el.textContent()) ?? "").trim().split(" ")[0]!.replaceAll(",", ""));
  };
  return {
    leads: await val("leads"), websiteLeads: await val("leads", "website"),
    bookings: await val("bookings"), websiteBookings: await val("bookings", "website"),
  };
}

async function staffPage(browser: Browser, info: TestInfo) {
  const { viewport, isMobile, hasTouch, deviceScaleFactor } = info.project.use;
  const context = await browser.newContext({
    baseURL: LIVE.webUrl, serviceWorkers: "block",
    ...(viewport ? { viewport } : {}), ...(isMobile ? { isMobile } : {}),
    ...(hasTouch ? { hasTouch } : {}), ...(deviceScaleFactor ? { deviceScaleFactor } : {}),
  });
  const page = await context.newPage();
  await signInThroughPage(page, "/", STAFF_EMAIL);
  return { page, close: () => context.close() };
}

test("a website booking shows in Calendar, Customers, Inbox and Home, and an owner queues a reply", async ({ page, browser }, info) => {
  test.setTimeout(150_000);
  const tag = randomUUID().slice(0, 6);
  const name = `Odile Ferrant ${tag}`;
  const notes = `Could we look at emerald settings before the visit? (${tag})`;
  const before = await homeTiles(page);
  await expect(region(page, "Revenue this week")).toBeVisible();

  const key = await bookingKey(page);
  const visitor = await browser.newContext();
  try {
    const booker = await visitor.newPage();
    await booker.goto(`${LIVE.apiUrl}/book/${key}`);
    await bookPublicSlot(booker, name, `odile.${tag}@example.com`, { notes });
  } finally {
    await visitor.close();
  }

  await page.goto("/calendar");
  await expect(tid(await findWebsiteBooking(page, name), "website-badge")).toHaveText("Website");
  await navTo(page, "Customers");
  await page.getByLabel("Search customers").fill(tag);
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();

  await navTo(page, "Inbox");
  const threadLink = page.getByRole("link", { name: new RegExp(name) });
  await expect(threadLink.getByText("Needs reply")).toBeVisible();
  await threadLink.click();
  const pane = page.getByRole("article");
  await expect(pane.getByRole("heading", { level: 2, name })).toBeFocused();
  const request = pane.locator("[data-entry=request]");
  await expect(request).toContainText(notes);
  await expect(request).toContainText("Website request · Booking page");
  const threadUrl = page.url();
  await request.getByRole("link").click();
  await expect(page).toHaveURL(/\/calendar\?date=\d{4}-\d{2}-\d{2}&calendar=/);
  await expect(page.locator('li[data-source="website"]').filter({ hasText: name })).toBeVisible();

  const staff = await staffPage(browser, info);
  try {
    const resultsCalls: string[] = [];
    const ownerCalls: string[] = [];
    staff.page.on("request", (call) => {
      if (call.url().includes("/api/v1/home/")) resultsCalls.push(call.url());
      const p = new URL(call.url()).pathname;
      if (p === "/api/v1/wallet" || p === "/api/v1/connections") ownerCalls.push(p);
    });
    await staff.page.goto("/");
    await expect(staff.page.getByRole("heading", { name: "Next appointments" })).toBeVisible();
    await expect(region(staff.page, "Revenue this week")).toHaveCount(0);
    await expect(tid(staff.page, "tile-leads")).toHaveCount(0);
    await staff.page.goto(threadUrl);
    const staffPane = staff.page.getByRole("article");
    await staffPane.getByLabel(`Reply to ${name}`).fill(`Hello from the front desk (${tag}).`);
    await staffPane.getByRole("button", { name: "Save draft" }).click();
    await expect(statusText(staff.page, "Draft saved. An owner approves it before it is queued to send.")).toBeVisible();
    const staffDraft = staffPane.locator("[data-entry=reply]").filter({ hasText: "front desk" });
    await expect(tid(staffDraft, "reply-status")).toHaveText("Draft");
    await expect(staffDraft).toContainText("Waiting for an owner to approve it before it is queued to send.");
    await expect(staffDraft.getByRole("button", { name: "Approve and queue" })).toHaveCount(0);
    await expect(staffDraft.getByRole("button", { name: "Discard" })).toBeVisible();
    expect(resultsCalls, "staff requests for Home results").toEqual([]);
    expect(ownerCalls, "staff requests for the wallet or Shopify").toEqual([]);
  } finally {
    await staff.close();
  }

  await page.goto(threadUrl);
  await expect(pane.locator("[data-entry=reply]").filter({ hasText: "front desk" })).toContainText(`Drafted by ${STAFF_EMAIL}`);
  await pane.getByLabel("Subject (optional)").fill("Emerald settings");
  await pane.getByLabel(`Reply to ${name}`).fill(`Hi Odile, we will have emerald settings ready (${tag}).`);
  await pane.getByRole("button", { name: "Save draft" }).click();
  const mine = pane.locator("[data-entry=reply]").filter({ hasText: "emerald settings ready" });
  await expect(tid(mine, "reply-status")).toHaveText("Draft");
  await expect(mine).toContainText("Emerald settings");
  await expect(mine).toContainText("Drafted by you");
  await mine.getByRole("button", { name: "Approve and queue" }).click();
  await expect(statusText(page, "Approved. The reply is queued for delivery.")).toBeVisible();
  await expect(tid(mine, "reply-status")).toHaveText("Approved and queued");
  await expect(mine).toContainText("Approved by you");
  await expect(pane.locator("header").getByText("Needs reply")).toHaveCount(0);
  const staffDraft = pane.locator("[data-entry=reply]").filter({ hasText: "front desk" });
  await staffDraft.getByRole("button", { name: "Discard" }).click();
  await expect(staffDraft).toHaveCount(0);
  await shot(page, "22-inbox-thread", info.project.name, LIVE_PREFIX);

  expect(await homeTiles(page)).toEqual({
    leads: before.leads + 1, websiteLeads: before.websiteLeads + 1,
    bookings: before.bookings + 1, websiteBookings: before.websiteBookings + 1,
  });
  await expect(tid(page, "results-ranges")).toContainText("This week: ");
  await shot(page, "23-home-results", info.project.name, LIVE_PREFIX);
});

test("sets a deal's value and lead source, and reloads after someone else changed it", async ({ page, request }, info) => {
  const phone = info.project.name === "phone";
  const title = phone ? "Diamond stud upgrade" : "Pearl strand restring and clasp";
  await page.goto("/customers?view=pipeline");
  const card = dealCard(page, title);
  if (phone) await page.getByRole("button", { name: /^Inquiry/ }).click();
  await expect(tid(card, "deal-value")).toHaveText("No value yet");
  await card.getByRole("button", { name: `Edit details of ${title}` }).click();
  const dialog = dlg(page, "Deal details");
  await dialog.getByLabel("Value").fill("5200");
  await dialog.getByLabel("Lead source").selectOption({ label: "Referral" });
  await dialog.getByRole("button", { name: "Save details" }).click();
  await expect(dialog).toBeHidden();
  await expect(tid(card, "deal-value")).toHaveText("$5,200");
  await expect(tid(card, "deal-source")).toHaveText("From Referral");

  await expectFetched(page);
  await card.getByRole("button", { name: `Edit details of ${title}` }).click();
  const deal = await findDeal(request, title);
  const touched = await postAsOther(request, `/v1/crm/deals/${deal.id}/details`, {
    expectedRevision: deal.revision, value: { amountMinor: 520000, currency: "USD" }, leadSource: "phone",
  });
  expect(touched.status()).toBe(200);
  await dialog.getByLabel("Value").fill("6100");
  await dialog.getByRole("button", { name: "Save details" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Someone changed this deal since you opened it. Reloaded: your changes are kept and theirs fill the rest. "
    + "Check the details and save again.",
  );
  await expect(dialog.getByLabel("Value")).toHaveValue("6100");
  await expect(dialog.getByLabel("Lead source")).toHaveValue("phone");
  await dialog.getByRole("button", { name: "Save details" }).click();
  await expect(dialog).toBeHidden();
  await expect(tid(card, "deal-value")).toHaveText("$6,100");
  await expect(tid(card, "deal-source")).toHaveText("From Phone");
});
