import { expect, test, type Page } from "@playwright/test";
import { DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { actAs, btn, clickLnk, expectGone, expectIdle, h1, lnk, mainNav, openAccountMenu, openPage, tid } from "./helpers";

const allKeys = (page: Page) => page.evaluate(() => window.__zsQueryClient!.getQueryCache().getAll().map((q) => q.queryKey));
const cachedKeys = (page: Page) => page.evaluate(() => window.__zsQueryClient!.getQueryCache().getAll()
  .filter((q) => q.state.data !== undefined || q.state.error !== null).map((q) => q.queryKey));

test.describe("signed-in identity", () => {
  test("names the business and the person from the session, with the real role", async ({ page }) => {
    await openPage(page, "/", "This week");
    await expect(page.getByText(/^(Good (morning|afternoon|evening)|Hello)\./)).toBeVisible();
    await openAccountMenu(page);
    await expect(page.getByRole("menu")).toContainText("mara@haldenrowe.example, Owner · Halden & Rowe Fine Jewelry");
    await page.keyboard.press("Escape");

    await actAs(page, "staff");
    await openAccountMenu(page);
    await expect(page.getByRole("menu")).toContainText("jonah@haldenrowe.example, Staff · Halden & Rowe Fine Jewelry");
    await expect(page.getByRole("menu")).not.toContainText("Owner");
    await page.keyboard.press("Escape");
    await actAs(page, "owner");
  });

  test("names no business on the sign-in page or in the tab title", async ({ page }) => {
    await page.goto("/sign-in");
    await expect(h1(page, "Sign in")).toBeVisible();
    await expect(page.getByRole("main")).not.toContainText("Halden");
    await expect(page).toHaveTitle("Sign in | Zero Sum Business");
    await page.goto("/sign-up");
    await expect(h1(page, "Sign up")).toBeVisible();
    await expect(page.getByRole("main")).toContainText("It needs no sign-up.");
    await expect(page.getByRole("main")).not.toContainText("Halden");
    await expect(page).toHaveTitle("Sign up | Zero Sum Business");
    await page.goto("/nope-xyz");
    await expect(page).toHaveTitle("Page not found | Zero Sum Business");
  });
});

test.describe("session and cache", () => {
  test("scopes every cached query to the signed-in tenant", async ({ page }) => {
    await page.goto("/customers");
    await expect(lnk(page, /Marguerite Okafor/)).toBeVisible();
    await page.goto("/customers?view=pipeline");
    await expect(page.locator("[data-deal-id]").first()).toBeVisible();
    const keys = await allKeys(page);
    expect(keys.length).toBeGreaterThan(2);
    for (const key of keys) expect(key[0], JSON.stringify(key)).toBe(DEMO_TENANT_ID);
  });

  test("signing out empties the cache and shows a signed-out screen", async ({ page }) => {
    await page.goto("/customers");
    await expect(lnk(page, /Marguerite Okafor/)).toBeVisible();
    expect((await cachedKeys(page)).length).toBeGreaterThan(0);
    await expect(page.getByLabel(/need attention/).filter({ visible: true })).toHaveCount(1);

    await openAccountMenu(page);
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(h1(page, "You are signed out")).toBeVisible();
    await expectGone(lnk(page, /Marguerite Okafor/), page.getByLabel(/need attention/));
    await expect.poll(() => cachedKeys(page)).toEqual([]);

    await clickLnk(mainNav(page), "Calendar");
    await expect(tid(page, "signed-out")).toBeVisible();
    expect(await cachedKeys(page)).toEqual([]);
    for (const key of await allKeys(page)) expect(key[0]).toBe("signed-out");

    await clickLnk(page, "Sign in", true);
    await expect(h1(page, "This week")).toBeVisible();
    await expectGone(tid(page, "signed-out"));
  });

  test("a 401 ends the session instead of offering Try again", async ({ page }) => {
    await page.goto("/calendar");
    await expectIdle(page);
    await page.evaluate(() => window.__zsDemo!.expireSession());
    await clickLnk(mainNav(page), "Customers");
    await expect(h1(page, "Your session ended")).toBeVisible();
    await expectGone(btn(page, "Try again"));
    await expect(lnk(page, "Sign in again")).toBeVisible();
    await expect.poll(() => cachedKeys(page)).toEqual([]);
  });
});
