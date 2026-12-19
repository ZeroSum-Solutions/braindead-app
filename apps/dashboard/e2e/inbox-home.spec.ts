import { expect, test, type Page } from "@playwright/test";
import {
  btn, dealCard, dlg, expectFetched, expectGone, expectIdle, expectNoOverflow, expectNoSample, expectTexts,
  h1, lnk, mainNav, navTo, openBookingOnFirstOpenDay, openPage, openPipeline, region, shot, statusText, tid, writes,
} from "./helpers";

const replyBubble = (p: Page, text: string) => p.locator("[data-entry=reply]").filter({ hasText: text });
const openThread = async (p: Page, name: string) => {
  await p.goto("/inbox");
  await lnk(p, new RegExp(name)).click();
  await expect(p.getByRole("heading", { level: 2, name })).toBeFocused();
  await expectIdle(p);
};

test("drafts a reply, approves it into the delivery queue, and discards another", async ({ page }, info) => {
  await openPage(page, "/inbox", "Inbox");
  await expectNoSample(page.getByRole("main"));
  await expectGone(page.getByText("Replies send in the next release"));
  const linnea = lnk(page, /Linnea Castellanos/);
  await expect(linnea.getByText("Needs reply")).toBeVisible();
  await expect(lnk(page, /Noor Haddad/).getByText("1 draft")).toBeVisible();
  await expect(lnk(page, /M\. Okafor/).getByText("Needs review")).toBeVisible();

  await linnea.click();
  await expect(page).toHaveURL(/\/inbox\/c_[0-9a-f-]{36}$/);
  const pane = page.getByRole("article");
  await expect(pane.getByRole("heading", { level: 2, name: "Linnea Castellanos" })).toBeFocused();
  const req = pane.locator("[data-entry=request]");
  await expectTexts(req, ["Looking at sapphire halos.", "Website request · Website widget"]);
  await expect(req.getByRole("link")).toHaveAttribute("href", /^\/calendar\?date=\d{4}-\d{2}-\d{2}&calendar=[0-9a-f-]{36}$/);

  await pane.getByLabel("Subject (optional)").fill("Sapphire halos");
  await pane.getByLabel("Reply to Linnea Castellanos").fill("Hi Linnea, we have three sapphire halos set aside for your visit.");
  await btn(pane, "Save draft").click();
  await expect(statusText(page, "Draft saved. Approve it to queue it for delivery.")).toBeVisible();
  const draft = replyBubble(page, "three sapphire halos");
  await expect(tid(draft, "reply-status")).toHaveText("Draft");
  await expectTexts(draft, ["Sapphire halos", "Drafted by you"]);
  await expect(pane.getByLabel("Reply to Linnea Castellanos")).toHaveValue("");
  await shot(page, "21-inbox-draft", info.project.name);

  await btn(draft, "Approve and queue").click();
  await expect(statusText(page, "Approved. The reply is queued for delivery.")).toBeVisible();
  await expect(tid(draft, "reply-status")).toHaveText("Approved and queued");
  await expect(draft).toContainText("Approved by you");
  await expectGone(draft.getByRole("button"), pane.locator("header").getByText("Needs reply"));
  await expect(draft).toBeFocused();

  await pane.getByLabel("Reply to Linnea Castellanos").fill("Never mind this one.");
  await btn(pane, "Save draft").click();
  const second = replyBubble(page, "Never mind this one.");
  await expect(tid(second, "reply-status")).toHaveText("Draft");
  await btn(second, "Discard").click();
  await expect(statusText(page, "Draft discarded.")).toBeVisible();
  await expectGone(second);
  await expect(pane.getByRole("list", { name: "Messages" })).toBeFocused();
  await expect(tid(draft, "reply-status")).toHaveText("Approved and queued");
});

test("refuses an empty reply without sending anything", async ({ page }) => {
  await openThread(page, "Linnea Castellanos");
  const before = (await writes(page)).length;
  await btn(page, "Save draft").click();
  await expect(page.getByRole("article").getByRole("alert")).toHaveText("Write a reply first.");
  const reply = page.getByLabel("Reply to Linnea Castellanos");
  await expect(reply).toHaveAttribute("aria-invalid", "true");
  await expect(reply).toHaveAccessibleDescription(/^Write a reply first\./);
  await expect(reply).toBeFocused();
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

  await lnk(pane, "Review in Customers").click();
  await expect(h1(page, "Customers")).toBeVisible();
  await btn(tid(page, "website-request").filter({ hasText: "M. Okafor" }), "Same person as Marguerite Okafor").click();
  await expect(statusText(page, "Linked the booking to Marguerite Okafor.")).toBeVisible();
  await navTo(page, "Inbox");
  await expectGone(lnk(page, /M\. Okafor/));
  await lnk(page, /Marguerite Okafor/).click();
  await expect(page.getByRole("article").locator("[data-entry=request]").filter({ hasText: "Clasp keeps opening." })).toBeVisible();
});

test("says so when another owner approved the draft first, or the customer has no email", async ({ page }) => {
  await openThread(page, "Noor Haddad");
  const draft = page.locator("[data-entry=reply][data-status=draft]");
  const replyId = await draft.getAttribute("data-reply-id");
  await page.evaluate((id) => window.__zsDemo!.approveReplyElsewhere(id!), replyId);
  await btn(draft, "Approve and queue").click();
  const step = tid(page, "reply-step-error");
  await expect(step.getByRole("status")).toHaveText(/^Already approved by you\. It is queued for delivery\.$/);
  await expectGone(step.getByRole("alert"));
  await expect(tid(page.locator(`[data-reply-id="${replyId}"]`), "reply-status")).toHaveText("Approved and queued");

  await openThread(page, "Dashiell Moreau");
  await expect(page.getByRole("article").getByText(/has no email address yet/).first()).toBeVisible();
  // I-6 no_email: button disabled until customer record has an email.
  const blocked = page.locator("[data-entry=reply][data-status=draft]");
  await expect(btn(blocked, "Approve and queue")).toBeDisabled();
  await expect(blocked).toContainText("Add an email address to the customer record to approve it.");
  await expect(lnk(blocked, "Open customer record")).toHaveAttribute("href", /^\/customers\/[0-9a-f-]{36}$/);
  await expect(tid(blocked, "reply-status")).toHaveText("Draft");
});

test("a long unbroken preview wraps inside the list and leaves the open conversation usable", async ({ page }, info) => {
  await openThread(page, "Celeste Vandermeer");
  const pane = page.getByRole("article");
  await pane.getByLabel("Reply to Celeste Vandermeer").fill("Engraving".repeat(40));
  await btn(pane, "Save draft").click();
  await expect(statusText(page, /^Draft saved\./)).toBeVisible();
  await lnk(mainNav(page), "Inbox").click();
  await expect(page).toHaveURL(/\/inbox$/);
  const list = page.getByRole("list", { name: "Conversations" });
  await expect(lnk(list, /Celeste Vandermeer/).getByText(/^(Engraving)+/)).toBeVisible();
  await expect(lnk(page, /Noor Haddad/).getByText("1 draft")).toBeVisible();
  await expectNoOverflow(page);
  const [listBox, rowBox] = await Promise.all([list.boundingBox(), list.getByRole("listitem").first().boundingBox()]);
  expect(rowBox!.width).toBeLessThanOrEqual(listBox!.width + 1);
  if (info.project.name === "desktop") {
    await lnk(page, /Noor Haddad/).click();
    await btn(page.locator("[data-entry=reply][data-status=draft]"), "Discard").click();
    await expect(statusText(page, "Draft discarded.")).toBeVisible();
  }
});

test("Home says it is offline instead of loading for ever", async ({ page, context }) => {
  await page.goto("/inbox");
  await expect(page.getByRole("list", { name: "Conversations" })).toBeVisible();
  await context.setOffline(true);
  try {
    await lnk(mainNav(page), "Home").click();
    await expect(region(page, "Next appointments").getByRole("alert")).toContainText("You look offline.");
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
  const { dialog, slots } = await openBookingOnFirstOpenDay(page);
  const label = (await slots.first().textContent()) ?? "";
  await slots.first().click();
  await btn(dialog, `Book ${label}`).click();
  await expect(statusText(page, /^Booked /)).toBeVisible();

  await navTo(page, "Customers");
  await lnk(page, "Pipeline").click();
  if (info.project.name === "phone") await btn(page, /^Design/).click();
  const ring = dealCard(page, "Custom engagement ring, 2 ct oval");
  await expect(tid(ring, "deal-value")).toHaveText("$14,500");
  await ring.getByRole("combobox").selectOption({ label: "Delivered" });
  await expect(statusText(page, "Moved to Delivered.")).toBeVisible();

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
  await lnk(mainNav(page), "Home").click();
  const lede = page.getByRole("main").locator("p").filter({ hasText: /^(Good (morning|afternoon|evening)|Hello)\./ });
  await expect(lede).toContainText("Couldn't check everything.", { timeout: 10_000 });
  const cal = region(page, "Needs you now").locator('a[href="/calendar"]');
  const next = region(page, "Next appointments");
  await expect(cal).toContainText("Couldn't check", { timeout: 10_000 });
  await expect(next.getByRole("alert")).toBeVisible({ timeout: 10_000 });
  await page.evaluate(() => window.__zsDemo!.failBookingReads(false));
  await btn(lede, "Try again").click();
  await expect(lede).toContainText(/Nothing needs you right now\.|(One thing needs|(Two|Three) things need) you today\./);
  await expectGone(btn(lede, "Try again"), next.getByRole("alert"));
  await expect(cal).not.toContainText("Couldn't check");
  await expect(cal).toContainText(/Next: |No appointments coming up/);
});

test("sets a deal's value and lead source, and reloads when someone else changed it", async ({ page }, info) => {
  await openPipeline(page, false);
  const bands = dealCard(page, "Matching wedding bands");
  await expectTexts(tid(bands, "deal-value"), ["No value yet"]);
  await expectTexts(tid(bands, "deal-source"), ["From Social"]);
  await btn(bands, "Edit details of Matching wedding bands").click();
  const dialog = dlg(page, "Deal details");
  await expect(dialog.getByLabel("Currency")).toHaveValue("USD");
  await dialog.getByLabel("Value").fill("abc");
  await btn(dialog, "Save details").click();
  await expect(dialog.getByRole("alert")).toHaveText("Enter an amount like 1250 or 1250.50.");
  await dialog.getByLabel("Value").fill("5,200");
  await dialog.getByLabel("Lead source").selectOption({ label: "Referral" });
  await btn(dialog, "Save details").click();
  await expect(statusText(page, "Saved the details of Matching wedding bands.")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expectTexts(tid(bands, "deal-value"), ["$5,200"]);
  await expectTexts(tid(bands, "deal-source"), ["From Referral"]);

  if (info.project.name === "phone") await btn(page, /^Delivered/).click();
  const studs = dealCard(page, "Diamond stud upgrade, 1 ct each");
  await expect(tid(studs, "deal-won")).toHaveText(/^Won /);
  await expectFetched(page);
  const dealId = await studs.getAttribute("data-deal-id");
  await btn(studs, /^Edit details of/).click();
  const leadSource = await dialog.getByLabel("Lead source").inputValue();
  const before = await page.evaluate((id) => window.__zsDemo!.editDealElsewhere(id!, { leadSource: "ads" }), dealId);
  await dialog.getByLabel("Value").fill("6500");
  await btn(dialog, "Save details").click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "Someone changed this deal since you opened it. Reloaded: your changes are kept and theirs fill the rest. "
    + "Check the details and save again.",
  );
  expect(leadSource).not.toBe("ads");
  await expect(dialog.getByLabel("Value")).toHaveValue("6500");
  await expect(dialog.getByLabel("Lead source")).toHaveValue("ads");
  await btn(dialog, "Save details").click();
  await expect(dialog).toBeHidden();
  await expectTexts(tid(studs, "deal-value"), ["$6,500"]);
  await expectTexts(tid(studs, "deal-source"), ["From Ads"]);
  const saves = (await writes(page, "crm.deal.set-details"))
    .filter((w) => (w.payload as { dealId: string }).dealId === dealId)
    .map((w) => w.payload as { expectedRevision: number; leadSource: string | null });
  expect(saves.slice(-2)).toEqual([
    expect.objectContaining({ expectedRevision: before.revision - 1, leadSource: leadSource || null }),
    expect.objectContaining({ expectedRevision: before.revision, leadSource: "ads" }),
  ]);
});
