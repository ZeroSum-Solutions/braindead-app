import { expect, test, type Page } from "@playwright/test";
import {
  bookFirstSlot, btn, clickAndStatus, clickBtn, clickLnk, dealCard, dlg, expectAlert, expectFetched, expectGone, expectHidden,
  expectIdle, expectInvalid, expectNoOverflow, expectNoSample, expectStatus, expectTexts, expectTids, expectValues,
  fillAndClick, fillLabels, h1, lnk, mainNav, navTo, openPage, openPipeline, region, shot, submitDlg, tid, writes,
} from "./helpers";

const replyBubble = (p: Page, text: string) => p.locator("[data-entry=reply]").filter({ hasText: text });
const openThread = async (p: Page, name: string) => {
  await p.goto("/inbox");
  await clickLnk(p, new RegExp(name));
  await expect(p.getByRole("heading", { level: 2, name })).toBeFocused();
  await expectIdle(p);
};

test("drafts a reply, approves it into the delivery queue, and discards another", async ({ page }, info) => {
  await openPage(page, "/inbox", "Inbox");
  await expectNoSample(page.getByRole("main"));
  await expectGone(page.getByText("Replies send in the next release"));
  const linnea = lnk(page, /Linnea Castellanos/);
  for (const [who, badge] of [
    [linnea, "Needs reply"], [lnk(page, /Noor Haddad/), "1 draft"], [lnk(page, /M\. Okafor/), "Needs review"],
  ] as const) {
    await expect(who.getByText(badge)).toBeVisible();
  }

  await linnea.click();
  await expect(page).toHaveURL(/\/inbox\/c_[0-9a-f-]{36}$/);
  const pane = page.getByRole("article");
  await expect(pane.getByRole("heading", { level: 2, name: "Linnea Castellanos" })).toBeFocused();
  const req = pane.locator("[data-entry=request]");
  await expectTexts(req, ["Looking at sapphire halos.", "Website request · Website widget"]);
  await expect(req.getByRole("link")).toHaveAttribute("href", /^\/calendar\?date=\d{4}-\d{2}-\d{2}&calendar=[0-9a-f-]{36}$/);

  await fillAndClick(pane, {
    "Subject (optional)": "Sapphire halos",
    "Reply to Linnea Castellanos": "Hi Linnea, we have three sapphire halos set aside for your visit.",
  }, "Save draft");
  await expectStatus(page, "Draft saved. Approve it to queue it for delivery.");
  const draft = replyBubble(page, "three sapphire halos");
  await expect(tid(draft, "reply-status")).toHaveText("Draft");
  await expectTexts(draft, ["Sapphire halos", "Drafted by you"]);
  await expect(pane.getByLabel("Reply to Linnea Castellanos")).toHaveValue("");
  await shot(page, "21-inbox-draft", info.project.name);

  await clickAndStatus(page, draft, "Approve and queue", "Approved. The reply is queued for delivery.");
  await expect(tid(draft, "reply-status")).toHaveText("Approved and queued");
  await expect(draft).toContainText("Approved by you");
  await expectGone(draft.getByRole("button"), pane.locator("header").getByText("Needs reply"));
  await expect(draft).toBeFocused();

  await fillAndClick(pane, { "Reply to Linnea Castellanos": "Never mind this one." }, "Save draft");
  const second = replyBubble(page, "Never mind this one.");
  await expect(tid(second, "reply-status")).toHaveText("Draft");
  await clickAndStatus(page, second, "Discard", "Draft discarded.");
  await expectGone(second);
  await expect(pane.getByRole("list", { name: "Messages" })).toBeFocused();
  await expect(tid(draft, "reply-status")).toHaveText("Approved and queued");
});

test("refuses an empty reply without sending anything", async ({ page }) => {
  await openThread(page, "Linnea Castellanos");
  const before = (await writes(page)).length;
  await clickBtn(page, "Save draft");
  await expectAlert(page.getByRole("article"), "Write a reply first.");
  const reply = page.getByLabel("Reply to Linnea Castellanos");
  await expectInvalid(reply, /^Write a reply first\./, true);
  await reply.fill("Hi Linnea.");
  await expectGone(page.getByRole("article").getByRole("alert"));
  expect((await writes(page)).length).toBe(before);
});

test("a visitor's request must be reviewed in Customers before anyone replies", async ({ page }, info) => {
  await openThread(page, "M. Okafor");
  const pane = page.getByRole("article");
  await expect(tid(pane, "visitor-notice")).toContainText("not linked to a customer yet");
  await expectGone(pane.getByRole("textbox"), btn(pane, "Save draft"));
  await expect(pane.locator("[data-entry=request]")).toContainText("Clasp keeps opening.");
  await shot(page, "22-inbox-visitor", info.project.name);

  await clickLnk(pane, "Review in Customers");
  await expect(h1(page, "Customers")).toBeVisible();
  await clickAndStatus(
    page, tid(page, "website-request").filter({ hasText: "M. Okafor" }), "Same person as Marguerite Okafor",
    "Linked the booking to Marguerite Okafor.",
  );
  await navTo(page, "Inbox");
  await expectGone(lnk(page, /M\. Okafor/));
  await clickLnk(page, /Marguerite Okafor/);
  await expect(page.getByRole("article").locator("[data-entry=request]").filter({ hasText: "Clasp keeps opening." })).toBeVisible();
});

test("says so when another owner approved the draft first, or the customer has no email", async ({ page }) => {
  await openThread(page, "Noor Haddad");
  const draft = page.locator("[data-entry=reply][data-status=draft]");
  const replyId = await draft.getAttribute("data-reply-id");
  await page.evaluate((id) => window.__zsDemo!.approveReplyElsewhere(id!), replyId);
  await clickBtn(draft, "Approve and queue");
  const step = tid(page, "reply-step-error");
  await expect(step.getByRole("status")).toHaveText(/^Already approved by you\. It is queued for delivery\.$/);
  await expectGone(step.getByRole("alert"));
  await expect(tid(page.locator(`[data-reply-id="${replyId}"]`), "reply-status")).toHaveText("Approved and queued");

  await openThread(page, "Dashiell Moreau");
  await expect(page.getByRole("article").getByText(/has no email address yet/).first()).toBeVisible();
  const blocked = page.locator("[data-entry=reply][data-status=draft]");
  await expect(btn(blocked, "Approve and queue")).toBeDisabled();
  await expect(blocked).toContainText("Add an email address to the customer record to approve it.");
  await expect(lnk(blocked, "Open customer record")).toHaveAttribute("href", /^\/customers\/[0-9a-f-]{36}$/);
  await expect(tid(blocked, "reply-status")).toHaveText("Draft");
});

test("a long unbroken preview wraps inside the list and leaves the open conversation usable", async ({ page }, info) => {
  await openThread(page, "Celeste Vandermeer");
  await fillAndClick(page.getByRole("article"), { "Reply to Celeste Vandermeer": "Engraving".repeat(40) }, "Save draft");
  await expectStatus(page, /^Draft saved\./);
  await clickLnk(mainNav(page), "Inbox");
  await expect(page).toHaveURL(/\/inbox$/);
  const list = page.getByRole("list", { name: "Conversations" });
  await expect(lnk(list, /Celeste Vandermeer/).getByText(/^(Engraving)+/)).toBeVisible();
  await expect(lnk(page, /Noor Haddad/).getByText("1 draft")).toBeVisible();
  await expectNoOverflow(page);
  const [listBox, rowBox] = await Promise.all([list.boundingBox(), list.getByRole("listitem").first().boundingBox()]);
  expect(rowBox!.width).toBeLessThanOrEqual(listBox!.width + 1);
  if (info.project.name === "desktop") {
    await clickLnk(page, /Noor Haddad/);
    await clickAndStatus(page, page.locator("[data-entry=reply][data-status=draft]"), "Discard", "Draft discarded.");
  }
});

test("Home says it is offline instead of loading for ever", async ({ page, context }) => {
  await page.goto("/inbox");
  await expect(page.getByRole("list", { name: "Conversations" })).toBeVisible();
  await context.setOffline(true);
  try {
    await clickLnk(mainNav(page), "Home");
    await expectAlert(region(page, "Next appointments"), "You look offline.", true);
    await expect(region(page, "Needs you now").locator('a[href="/calendar"]')).toContainText("Couldn't check");
    await expect(page.getByRole("main").getByText("Couldn't check everything.")).toBeVisible();
    await expectIdle(page);
  } finally {
    await context.setOffline(false);
  }
  await expectGone(region(page, "Next appointments").getByRole("alert"));
});

test("Home compares this week with last week, and counts a new booking and a won deal", async ({ page }, info) => {
  await openPage(page, "/", "This week");
  await expect(tid(page, "results-ranges")).toContainText(
    /^This week: Mon, .+ until Mon, .+\. Compared with the same span of last week: Mon, .+ until .+\. Times in America\/New York\.$/,
  );
  const bookings = tid(page, "tile-bookings");
  await expect(tid(bookings, "tile-value")).toHaveText(/^\d+$/);
  const before = Number(await tid(bookings, "tile-value").textContent());
  await expect(tid(page, "tile-leads").locator("[data-source=website]")).toContainText("Website");
  const revenue = region(page, "Revenue this week");
  await expect(tid(revenue, "revenue-value")).toHaveText("$13,750");
  await expect(revenue.locator("[data-source=website]")).toContainText("$7,350");
  await expect(revenue.locator("[data-source=walk_in]")).toContainText("Walk-in");
  await expectNoSample(revenue);
  await shot(page, "23-home-results", info.project.name);

  await navTo(page, "Calendar");
  await bookFirstSlot(page);
  await navTo(page, "Customers");
  await clickLnk(page, "Pipeline");
  if (info.project.name === "phone") await clickBtn(page, /^Design/);
  const ring = dealCard(page, "Custom engagement ring, 2 ct oval");
  await expect(tid(ring, "deal-value")).toHaveText("$14,500");
  await ring.getByRole("combobox").selectOption({ label: "Delivered" });
  await expectStatus(page, "Moved to Delivered.");

  await navTo(page, "Home", "This week");
  for (const l of [tid(bookings, "tile-value"), bookings.locator('[data-slot="kpi-value"]')]) {
    await expect(l).toHaveText(String(before + 1));
  }
  for (const l of [tid(revenue, "revenue-value"), revenue.locator('[data-slot="kpi-value"]')]) await expect(l).toHaveText("$28,250");
  await expect(revenue.locator("[data-source=referral]")).toContainText("$14,500");
});

test("Home's Try again brings back the needs-you line and the tray together", async ({ page }) => {
  await openPage(page, "/inbox", "Inbox");
  await page.evaluate(() => window.__zsDemo!.failBookingReads(true));
  await clickLnk(mainNav(page), "Home");
  const lede = page.getByRole("main").locator("p").filter({ hasText: /^(Good (morning|afternoon|evening)|Hello)\./ });
  await expect(lede).toContainText("Couldn't check everything.", { timeout: 10_000 });
  const cal = region(page, "Needs you now").locator('a[href="/calendar"]');
  const next = region(page, "Next appointments");
  await expect(cal).toContainText("Couldn't check", { timeout: 10_000 });
  await expect(next.getByRole("alert")).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => window.__zsDemo!.failBookingReads(false));
  await clickBtn(lede, "Try again");
  await expect(lede).toContainText(/Nothing needs you right now\.|(One thing needs|(Two|Three|Four) things need) you today\./);
  await expectGone(btn(lede, "Try again"), next.getByRole("alert"));
  await expect(cal).not.toContainText("Couldn't check");
  await expect(cal).toContainText(/Next: |No appointments coming up/);
});

test("sets a deal's value and lead source, and reloads when someone else changed it", async ({ page }, info) => {
  await openPipeline(page, false);
  const bands = dealCard(page, "Matching wedding bands");
  await expectTids(bands, { "deal-value": "No value yet", "deal-source": "From Social" }, true);
  await clickBtn(bands, "Edit details of Matching wedding bands");
  const dialog = dlg(page, "Deal details");
  await expect(dialog.getByLabel("Currency")).toHaveValue("USD");
  await fillAndClick(dialog, { Value: "abc" }, "Save details");
  await expectAlert(dialog, "Enter an amount like 1250 or 1250.50.");
  await fillLabels(dialog, { Value: "5,200" });
  await dialog.getByLabel("Lead source").selectOption({ label: "Referral" });
  await submitDlg(page, dialog, "Save details", "Saved the details of Matching wedding bands.");
  await expectTids(bands, { "deal-value": "$5,200", "deal-source": "From Referral" }, true);

  if (info.project.name === "phone") await clickBtn(page, /^Delivered/);
  const studs = dealCard(page, "Diamond stud upgrade, 1 ct each");
  await expect(tid(studs, "deal-won")).toHaveText(/^Won /);
  await expectFetched(page);
  const dealId = await studs.getAttribute("data-deal-id");
  await clickBtn(studs, /^Edit details of/);
  const leadSource = await dialog.getByLabel("Lead source").inputValue();
  const before = await page.evaluate((id) => window.__zsDemo!.editDealElsewhere(id!, { leadSource: "ads" }), dealId);
  await fillAndClick(dialog, { Value: "6500" }, "Save details");
  await expectAlert(
    dialog,
    "Someone changed this deal since you opened it. Reloaded: your changes are kept and theirs fill the rest. "
    + "Check the details and save again.",
  );
  expect(leadSource).not.toBe("ads");
  await expectValues(dialog, { Value: "6500", "Lead source": "ads" });
  await submitDlg(page, dialog, "Save details");
  await expectTids(studs, { "deal-value": "$6,500", "deal-source": "From Ads" }, true);
  const saves = (await writes(page, "crm.deal.set-details"))
    .filter((w) => (w.payload as { dealId: string }).dealId === dealId)
    .map((w) => w.payload as { expectedRevision: number; leadSource: string | null });
  expect(saves.slice(-2)).toEqual([
    expect.objectContaining({ expectedRevision: before.revision - 1, leadSource: leadSource || null }),
    expect.objectContaining({ expectedRevision: before.revision, leadSource: "ads" }),
  ]);
});
