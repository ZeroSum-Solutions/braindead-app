import type { BrowserContext, Page } from "@playwright/test";
import { dlg, region, tid } from "../helpers";
import { expect, signInThroughPage, STAFF_EMAIL, test } from "./fixtures";

// google-calendar.md G-1, G-2, G-5 against the real API and fake Google.
const NAME = "Showroom appointments";
const CONNECTIONS = "/account/connections";
const CALLBACK = "/api/calendar/google/callback";
const CONFIRM_RE = /^Connect owner-\d+@calendar\.test to Showroom appointments\?$/;
const grantCookie = async (ctx: BrowserContext) => (await ctx.cookies()).find((c) => c.name === "zs-calendar-grant");
const row = (page: Page, name = NAME) => tid(page, "gcal-row").filter({ has: page.getByRole("heading", { name, exact: true }) });
const confirmBox = (page: Page) => region(page, "Confirm Google account");

test("an owner connects a booking calendar through Google, confirms the account, then disconnects it", async ({ page }) => {
  await page.goto(CONNECTIONS);
  const showroom = row(page);
  await expect(tid(showroom, "gcal-status")).toHaveText("Not connected");
  const back = page.waitForResponse((r) => new URL(r.url()).pathname === CALLBACK);
  await showroom.getByRole("button", { name: `Connect ${NAME}` }).click();
  const cb = await back;
  expect(cb.status()).toBe(303);
  expect(cb.headers()["location"]).toBe(`${CONNECTIONS}?calendar=confirm`);
  expect(cb.headers()["referrer-policy"]).toBe("no-referrer");
  expect(await grantCookie(page.context())).toMatchObject({ path: "/api", httpOnly: true, sameSite: "Strict" });
  await expect(page).toHaveURL((u) => u.pathname === CONNECTIONS && u.search === "");

  const confirm = confirmBox(page);
  await expect(tid(confirm, "gcal-confirm-question")).toHaveText(CONFIRM_RE);
  await expect(tid(showroom, "gcal-status")).toHaveText("Waiting for confirmation");
  await confirm.getByRole("button", { name: "Connect calendar" }).click();
  await expect(tid(page, "gcal-return")).toHaveText("Google Calendar connected. Busy times start blocking slots after the first sync.");
  await expect(confirm).toBeHidden();
  expect(await grantCookie(page.context())).toBeUndefined();

  await expect(tid(showroom, "gcal-status")).toHaveText("Connected");
  await expect(tid(showroom, "gcal-account")).toHaveText(/^owner-\d+@calendar\.test$/);
  await expect(tid(showroom, "gcal-synced")).toHaveText("Waiting for the first sync");
  await expect(tid(row(page, "Repair intake"), "gcal-status")).toHaveText("Not connected");

  await showroom.getByRole("button", { name: `Disconnect ${NAME}` }).click();
  await dlg(page, "Disconnect Google Calendar?").getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dlg(page, "Disconnect Google Calendar?")).toBeHidden();
  await expect(tid(showroom, "gcal-status")).toHaveText("Disconnecting");
  await page.reload();
  await expect(tid(row(page), "gcal-status")).toHaveText("Disconnecting");
});

test("a consent URL finished elsewhere connects nothing: another browser is refused, and relayed it waits for confirmation",
  async ({ page, request }) => {
    await page.goto(CONNECTIONS);
    let authorizeUrl = "";
    await page.route((u) => u.pathname === "/o/oauth2/v2/auth", async (route) => {
      authorizeUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Held</title>" });
    });
    await row(page).getByRole("button", { name: `Connect ${NAME}` }).click();
    await expect.poll(() => authorizeUrl).not.toBe("");
    await page.unrouteAll();

    const atGoogle = await request.get(authorizeUrl, { maxRedirects: 0 });
    expect(atGoogle.status()).toBe(302);
    const redirect = new URL(atGoogle.headers()["location"]!);
    expect(redirect.pathname).toBe(CALLBACK);
    const landed = await request.get(redirect.href, { maxRedirects: 0 });
    expect(landed.status()).toBe(303);
    expect(landed.headers()["location"]).toBe(`${CONNECTIONS}?calendar=error&reason=browser_mismatch`);

    await page.goto(CONNECTIONS);
    await expect(tid(row(page), "gcal-status")).toHaveText("Not connected");
    await page.goto(redirect.href);
    await expect(page).toHaveURL((u) => u.pathname === CONNECTIONS);
    const confirm = confirmBox(page);
    await expect(tid(confirm, "gcal-confirm-question")).toHaveText(CONFIRM_RE);
    await expect(tid(row(page), "gcal-status")).toHaveText("Waiting for confirmation");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(tid(page, "gcal-return")).toHaveText("Nothing was connected.");
    await expect(confirm).toBeHidden();
    expect(await grantCookie(page.context())).toBeUndefined();
    await page.reload();
    await expect(tid(row(page), "gcal-status")).toHaveText("Not connected");
    await expect(confirmBox(page)).toHaveCount(0);
  });

test("a confirm connects only the account shown: a grant replaced in another tab is refused and shown instead", async ({ page }) => {
  await page.goto(CONNECTIONS);
  await row(page).getByRole("button", { name: `Connect ${NAME}` }).click();
  const confirmA = confirmBox(page);
  await expect(tid(confirmA, "gcal-confirm-question")).toHaveText(/ to Showroom appointments\?$/);
  const shownA = await tid(confirmA, "gcal-confirm-question").textContent();

  const tabB = await page.context().newPage();
  await tabB.goto(CONNECTIONS);
  await row(tabB, "Repair intake").getByRole("button", { name: "Connect Repair intake" }).click();
  await expect(tid(confirmBox(tabB), "gcal-confirm-question")).toHaveText(/^Connect owner-\d+@calendar\.test to Repair intake\?$/);
  await tabB.close();

  await confirmA.getByRole("button", { name: "Connect calendar" }).click();
  await expect(tid(page, "gcal-return")).toHaveText(
    "Another Google account is now waiting here. Nothing was connected. Check the account below before you connect.",
  );
  const question = tid(confirmBox(page), "gcal-confirm-question");
  await expect(question).toHaveText(/^Connect owner-\d+@calendar\.test to Repair intake\?$/);
  await expect(question).not.toHaveText(shownA!);
  for (const [name, status] of [[NAME, "Not connected"], ["Repair intake", "Waiting for confirmation"]] as const) {
    await expect(tid(row(page, name), "gcal-status")).toHaveText(status);
  }
  expect(await grantCookie(page.context())).toBeDefined();
});

test("staff see the calendar status but cannot connect or disconnect", async ({ anonymousPage: page }) => {
  await signInThroughPage(page, CONNECTIONS, STAFF_EMAIL);
  await expect(tid(row(page), "gcal-status")).toHaveText("Not connected");
  await expect(row(page).getByRole("button", { name: `Connect ${NAME}` })).toBeDisabled();
  await expect(page.getByText("Only an owner can connect or disconnect calendars.")).toBeVisible();
});
