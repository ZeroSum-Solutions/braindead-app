import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, dlg, expectDisabled, expectGone, expectIdle, expectNoSample, expectTexts, expectTids,
  openPage, region, shot, tid, viewportShot, writes,
} from "./helpers";

// google-calendar.md G-1, G-2, G-5 on the demo adapter.
const SHOWROOM = "Showroom appointments";
const REPAIR = "Repair intake";
const ACCOUNT = "mara@haldenrowe.example";
const CONNECTED = "Google Calendar connected. Busy times start blocking slots after the first sync.";
const card = (p: Page) => region(p, "Google Calendar");
const row = (p: Page, name: string) => card(p).getByRole("listitem", { name });
const openConnections = (p: Page, search = "") => openPage(p, `/account/connections${search}`, "Connections");

async function startConnect(p: Page, name: string, label = `Connect ${name}`) {
  await btn(row(p, name), label).click();
  const panel = region(card(p), "Confirm Google account");
  await expect(panel.getByRole("heading", { level: 3 })).toHaveText(`Connect ${ACCOUNT} to ${name}?`);
  await expect(p).toHaveURL(/\/account\/connections$/);
  return panel;
}
async function connect(p: Page, name: string, label?: string) {
  const panel = await startConnect(p, name, label);
  await btn(panel, "Connect calendar").click();
  await expect(panel).toBeHidden();
  await expect(tid(card(p), "gcal-return")).toHaveText(CONNECTED);
  await expect(tid(row(p, name), "gcal-status")).toHaveText("Connected");
}

test("lists each booking calendar as live data, and no sample accounts", async ({ page }) => {
  await openConnections(page);
  await expectNoSample(card(page));
  for (const name of [SHOWROOM, REPAIR]) {
    await expect(tid(row(page, name), "gcal-status")).toHaveText("Not connected");
    await expect(btn(row(page, name), `Connect ${name}`)).toBeEnabled();
  }
  await expectGone(
    page.getByRole("heading", { level: 2, name: "Other accounts" }),
    page.getByRole("main").getByText("Instagram", { exact: true }),
  );
  await expect(page.getByRole("main").getByRole("heading", { name: "Google Calendar" })).toHaveCount(1);
});

test("an owner confirms the Google account, then sees it and its first sync", async ({ page }, info) => {
  await openConnections(page);
  const panel = await startConnect(page, SHOWROOM);
  await expect(panel).toHaveAttribute("data-testid", "gcal-confirm");
  await expect(panel).toHaveAccessibleDescription(
    "Check that this is your Google account. If you did not just connect a calendar, choose Cancel.",
  );
  // UI audit V-10: no second Connect while awaiting confirmation.
  await expect(tid(row(page, SHOWROOM), "gcal-status")).toHaveText("Waiting for confirmation");
  await expectGone(btn(row(page, SHOWROOM), `Connect ${SHOWROOM}`), tid(card(page), "gcal-return"));
  expect((await new AxeBuilder({ page }).include('[data-testid="gcal-confirm"]').analyze()).violations.map((v) => v.id)).toEqual([]);
  if (info.project.name === "phone") await viewportShot(page, "33-calendar-confirm", info.project.name);

  await btn(panel, "Connect calendar").click();
  await expect(panel).toBeHidden();
  const showroom = row(page, SHOWROOM);
  await expect(card(page).getByRole("status")).toHaveText(CONNECTED);
  await expect(tid(card(page), "gcal-return")).toBeFocused();
  await expectTids(showroom, { "gcal-status": "Connected", "gcal-account": ACCOUNT, "gcal-synced": "Waiting for the first sync" });
  await expect(btn(showroom, `Disconnect ${SHOWROOM}`)).toBeEnabled();
  await expectGone(btn(showroom, /^Connect/));
  await expect(tid(showroom, "gcal-synced")).toHaveText("Last synced just now", { timeout: 15_000 });
  await expect(tid(row(page, REPAIR), "gcal-status")).toHaveText("Not connected");
  await shot(page, "30-calendar-connected", info.project.name);
});

test("Cancel connects nothing and says so", async ({ page }) => {
  await openConnections(page);
  const panel = await startConnect(page, REPAIR);
  await btn(panel, "Cancel").click();
  await expect(panel).toBeHidden();
  await expect(card(page).getByRole("status")).toHaveText("Nothing was connected.");
  await expect(tid(card(page), "gcal-return")).toBeFocused();
  await expect(tid(row(page, REPAIR), "gcal-status")).toHaveText("Not connected");
  await expect(btn(row(page, REPAIR), `Connect ${REPAIR}`)).toBeEnabled();
  await page.evaluate(() => window.__zsQueryClient!.invalidateQueries());
  await expectIdle(page);
  await expectGone(region(card(page), "Confirm Google account"));
  expect((await writes(page)).filter((w) => w.operation.startsWith("calendar.")).length).toBe(0);
});

test("a confirm after the request expired says so and connects nothing", async ({ page }) => {
  await openConnections(page);
  const panel = await startConnect(page, SHOWROOM);
  await page.evaluate(() => window.__zsDemo!.expirePendingGrant());
  await btn(panel, "Connect calendar").click();
  await expect(panel).toBeHidden();
  await expect(card(page).getByRole("alert")).toHaveText("That connection request expired. Connect again.");
  await expect(tid(row(page, SHOWROOM), "gcal-status")).toHaveText("Not connected");
});

test("a later connection never opens with the disconnect dialog up", async ({ page }) => {
  await openConnections(page);
  await connect(page, REPAIR);
  const repair = row(page, REPAIR);
  await btn(repair, `Disconnect ${REPAIR}`).click();
  const dialog = dlg(page, "Disconnect Google Calendar?");
  await page.evaluate(() => window.__zsDemo!.loseNextResponse());
  await btn(dialog, "Disconnect", true).click();
  await expect(tid(repair, "gcal-status")).toHaveText("Disconnecting");
  await expect(dialog).toBeHidden();
  await expect(tid(repair, "gcal-status")).toHaveText("Not connected", { timeout: 15_000 });
  await connect(page, REPAIR);
  await expectGone(page.getByRole("dialog"));
  await expect(btn(repair, `Disconnect ${REPAIR}`)).toBeEnabled();
});

test("disconnecting asks first, then shows Disconnecting until the worker finishes", async ({ page }, info) => {
  await openConnections(page);
  await connect(page, REPAIR);
  const repair = row(page, REPAIR);
  const opener = btn(repair, `Disconnect ${REPAIR}`);
  await opener.click();
  const dialog = dlg(page, "Disconnect Google Calendar?");
  await btn(dialog, "Keep connected").click();
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(tid(repair, "gcal-status")).toHaveText("Connected");

  await opener.click();
  await expectTexts(dialog, [
    "Busy times from Google stop blocking this calendar's open slots.", "Events already added to Google stay in Google.",
  ]);
  if (info.project.name === "phone") await viewportShot(page, "31-calendar-disconnect", info.project.name);
  await btn(dialog, "Disconnect", true).click();
  await expect(dialog).toBeHidden();
  await expect(tid(repair, "gcal-status")).toHaveText("Disconnecting");
  await expect(repair.getByRole("heading", { name: REPAIR })).toBeFocused(); // U2-5
  await expectGone(tid(card(page), "gcal-return"), repair.getByRole("button")); // V-3
  await expect(tid(page, "toast").filter({ hasText: `Disconnecting ${REPAIR}.` })).toBeVisible();
  await expect(tid(repair, "gcal-status")).toHaveText("Not connected", { timeout: 15_000 });
  await expect(btn(repair, `Connect ${REPAIR}`)).toBeEnabled();
  expect((await writes(page, "calendar.google.disconnect")).map((w) => w.outcome)).toEqual(["applied"]);
});

test("a calendar that lost Google's access offers Reconnect", async ({ page }) => {
  await openConnections(page);
  await connect(page, SHOWROOM);
  await page.evaluate((id) => window.__zsDemo!.loseCalendarGrant(id), "0b7e5c1a-9d2f-4a3b-8c6d-1e2f3a4b5c61");
  await page.evaluate(() => window.__zsQueryClient!.invalidateQueries());
  const showroom = row(page, SHOWROOM);
  await expect(tid(showroom, "gcal-status")).toHaveText("Reconnect needed");
  await expect(tid(showroom, "gcal-warning")).toContainText("Google access ended.");
  await connect(page, SHOWROOM, `Reconnect ${SHOWROOM}`);
  await expect(tid(showroom, "gcal-synced")).toHaveText("Waiting for the first sync");
});

test("staff see the status, but connecting and disconnecting are for owners", async ({ page }) => {
  await openConnections(page);
  await connect(page, SHOWROOM);
  await actAs(page, "staff");
  const reason = "Only an owner can connect or disconnect calendars.";
  await expect(card(page).getByText(reason)).toBeVisible();
  await expectDisabled(row(page, SHOWROOM), [`Disconnect ${SHOWROOM}`], reason);
  await expectDisabled(row(page, REPAIR), [`Connect ${REPAIR}`], reason);
  await expect(tid(row(page, SHOWROOM), "gcal-account")).toHaveText(ACCOUNT);
});

test("says so when the server has no Google settings", async ({ page }) => {
  await openConnections(page);
  await page.evaluate(() => window.__zsDemo!.setGoogleCalendarConfigured(false));
  await btn(row(page, SHOWROOM), `Connect ${SHOWROOM}`).click();
  await expect(row(page, SHOWROOM).getByRole("alert")).toHaveText("Google Calendar is not set up on this server yet.");
  await expect(btn(row(page, SHOWROOM), `Connect ${SHOWROOM}`))
    .toHaveAccessibleDescription("Google Calendar is not set up on this server yet.");
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(tid(row(page, SHOWROOM), "gcal-status")).toHaveText("Not connected");
});

test("a notice from Google's return can be dismissed", async ({ page }) => {
  await openConnections(page, "?calendar=error&reason=invalid_state");
  const notice = tid(card(page), "gcal-return");
  await expect(notice).toBeVisible();
  await btn(notice, "Dismiss").click();
  await expectGone(notice);
  await expect(card(page).getByRole("heading", { name: "Google Calendar" })).toBeFocused();
});

test("explains an error from Google's return and takes the query off the address", async ({ page }, info) => {
  await openConnections(page, "?calendar=error&reason=browser_mismatch");
  const notice = card(page).getByRole("alert");
  await expect(notice).toHaveText("Finish connecting in the same browser you started in. Try again from this page.");
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(notice).toBeVisible();
  if (info.project.name === "phone") await shot(page, "32-calendar-return-error", info.project.name);
  await openConnections(page, "?calendar=error&reason=denied");
  await expect(card(page).getByRole("alert")).toHaveText("Google access was not allowed. Nothing changed.");
  await expect(page).toHaveURL(/\/account\/connections$/);
});

test("says connected on Google's success return", async ({ page }) => {
  await openConnections(page, "?calendar=connected");
  await expect(card(page).getByRole("status")).toHaveText(CONNECTED);
  await expect(page).toHaveURL(/\/account\/connections$/);
});
