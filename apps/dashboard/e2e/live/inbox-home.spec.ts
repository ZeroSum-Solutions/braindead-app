import { randomUUID } from "node:crypto";
import type { Browser, Page, TestInfo } from "@playwright/test";
import {
  btn, clickAndStatus, clickBtn, dealCard, dlg, expectAlert, expectFetched, expectGone, expectStatus, expectTexts, expectTids,
  expectValues, fillAndClick, findWebsiteBooking, lnk, navTo, region, shot, submitDlg, tid,
} from "../helpers";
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
  } finally { await visitor.close(); }

  await page.goto("/calendar");
  await expect(tid(await findWebsiteBooking(page, name), "website-badge")).toHaveText("Website");
  await navTo(page, "Customers");
  await page.getByLabel("Search customers").fill(tag);
  await expect(lnk(page, new RegExp(name))).toBeVisible();

  await navTo(page, "Inbox");
  const threadLink = lnk(page, new RegExp(name));
  await expect(threadLink.getByText("Needs reply")).toBeVisible();
  await threadLink.click();
  const pane = page.getByRole("article");
  await expect(pane.getByRole("heading", { level: 2, name })).toBeFocused();
  const request = pane.locator("[data-entry=request]");
  await expectTexts(request, [notes, "Website request · Booking page"]);
  const threadUrl = page.url();
  await request.getByRole("link").click();
  await expect(page).toHaveURL(/\/calendar\?date=\d{4}-\d{2}-\d{2}&calendar=/);
  await expect(page.locator('li[data-source="website"]').filter({ hasText: name })).toBeVisible();

  const staff = await staffPage(browser, info);
  try {
    const [resultsCalls, ownerCalls] = [[] as string[], [] as string[]];
    staff.page.on("request", (call) => {
      if (call.url().includes("/api/v1/home/results")) resultsCalls.push(call.url());
      const p = new URL(call.url()).pathname;
      if (p === "/api/v1/wallet" || p === "/api/v1/connections") ownerCalls.push(p);
    });
    await staff.page.goto("/");
    await expect(staff.page.getByRole("heading", { name: "Next appointments" })).toBeVisible();
    await expect(tid(staff.page, "briefing-new_leads")).toHaveText(/^\d+ new leads?\.$/);
    await expectGone(region(staff.page, "Revenue this week"), tid(staff.page, "tile-leads"), tid(staff.page, "briefing-approvals"));
    await staff.page.goto(threadUrl);
    const staffPane = staff.page.getByRole("article");
    await fillAndClick(staffPane, { [`Reply to ${name}`]: `Hello from the front desk (${tag}).` }, "Save draft");
    await expectStatus(staff.page, "Draft saved. An owner approves it before it is queued to send.");
    const staffDraft = staffPane.locator("[data-entry=reply]").filter({ hasText: "front desk" });
    await expect(tid(staffDraft, "reply-status")).toHaveText("Draft");
    await expect(staffDraft).toContainText("Waiting for an owner to approve it before it is queued to send.");
    await expectGone(btn(staffDraft, "Approve and queue"));
    await expect(btn(staffDraft, "Discard")).toBeVisible();
    expect(resultsCalls, "staff requests for Home results").toEqual([]);
    expect(ownerCalls, "staff requests for the wallet or Shopify").toEqual([]);
  } finally { await staff.close(); }

  await page.goto(threadUrl);
  await expect(pane.locator("[data-entry=reply]").filter({ hasText: "front desk" })).toContainText(`Drafted by ${STAFF_EMAIL}`);
  await fillAndClick(pane, {
    "Subject (optional)": "Emerald settings", [`Reply to ${name}`]: `Hi Odile, we will have emerald settings ready (${tag}).`,
  }, "Save draft");
  const mine = pane.locator("[data-entry=reply]").filter({ hasText: "emerald settings ready" });
  await expect(tid(mine, "reply-status")).toHaveText("Draft");
  await expectTexts(mine, ["Emerald settings", "Drafted by you"]);
  await clickAndStatus(page, mine, "Approve and queue", "Approved. The reply is queued for delivery.");
  await expect(tid(mine, "reply-status")).toHaveText("Approved and queued");
  await expect(mine).toContainText("Approved by you");
  await expectGone(pane.locator("header").getByText("Needs reply"));
  const staffDraft = pane.locator("[data-entry=reply]").filter({ hasText: "front desk" });
  await clickBtn(staffDraft, "Discard");
  await expectGone(staffDraft);
  await shot(page, "22-inbox-thread", info.project.name, LIVE_PREFIX);

  expect(await homeTiles(page)).toEqual({
    leads: before.leads + 1, websiteLeads: before.websiteLeads + 1,
    bookings: before.bookings + 1, websiteBookings: before.websiteBookings + 1,
  });
  await expect(tid(page, "results-ranges")).toContainText("This week: ");
  // The same briefing as at the start of this test: the real API kept when it was opened (H-10).
  await expect(tid(page, "briefing-new_leads")).toHaveText(/^\d+ new leads?\.$/);
  expect(await page.evaluate(async () => (await (await fetch("/api/v1/home/briefing?zone=UTC")).json()).opened)).toBe(true);
  await shot(page, "23-home-results", info.project.name, LIVE_PREFIX);
});

test("sets a deal's value and lead source, and reloads after someone else changed it", async ({ page, request }, info) => {
  const phone = info.project.name === "phone";
  const title = phone ? "Diamond stud upgrade" : "Pearl strand restring and clasp";
  await page.goto("/customers?view=pipeline");
  const card = dealCard(page, title);
  if (phone) await clickBtn(page, /^Inquiry/);
  await expect(tid(card, "deal-value")).toHaveText("No value yet");
  await clickBtn(card, `Edit details of ${title}`);
  const dialog = dlg(page, "Deal details");
  await dialog.getByLabel("Value").fill("5200");
  await dialog.getByLabel("Lead source").selectOption({ label: "Referral" });
  await submitDlg(page, dialog, "Save details");
  await expectTids(card, { "deal-value": "$5,200", "deal-source": "From Referral" });

  await expectFetched(page);
  await clickBtn(card, `Edit details of ${title}`);
  const deal = await findDeal(request, title);
  expect((await postAsOther(request, `/v1/crm/deals/${deal.id}/details`, {
    expectedRevision: deal.revision, value: { amountMinor: 520000, currency: "USD" }, leadSource: "phone",
  })).status()).toBe(200);
  await fillAndClick(dialog, { Value: "6100" }, "Save details");
  await expectAlert(
    dialog,
    "Someone changed this deal since you opened it. Reloaded: your changes are kept and theirs fill the rest. "
    + "Check the details and save again.",
  );
  await expectValues(dialog, { Value: "6100", "Lead source": "phone" });
  await submitDlg(page, dialog, "Save details");
  await expectTids(card, { "deal-value": "$6,100", "deal-source": "From Phone" });
});
