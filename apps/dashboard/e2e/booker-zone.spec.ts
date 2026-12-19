import { expect, test, type Page } from "@playwright/test";
import {
  BOOKER_ORIGIN, fillBookerDetails, jsonResp, makeBookerKey, pickFirstTime, serveBookerStatic, slotsAfter,
} from "./booker-helper";

// public-intake.md P-14: times in the business's zone named in words, visitor's time only when different.
const KEY = makeBookerKey("Zk3_-");
const RESOURCE_ID = "2b7c9d1e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const REQUEST_ID = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const WINTER = new Date("2026-11-10T12:00:00.000Z");

async function serve(page: Page, zone: string, posted: string[]) {
  await page.route(`${BOOKER_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const hit = serveBookerStatic(route, KEY, url.pathname);
    if (hit) return hit;
    if (url.pathname === `/public/v1/pages/${KEY}`) {
      return route.fulfill(jsonResp(200, {
        businessName: "Ironside Strength", title: "Book a free intro session", description: "Meet a coach and tour the gym.",
        resources: [{ id: RESOURCE_ID, name: "Intro session", timeZone: zone, slotLengthMinutes: 60 }],
        disclosure: { version: "2026-10-01", text: "We may send updates about this booking." },
      }));
    }
    if (url.pathname === `/public/v1/pages/${KEY}/slots`) {
      const slots = slotsAfter(url.searchParams.get("from")!, [15, 16, 17], [1, 2], 3_600_000);
      return route.fulfill(jsonResp(200, { resourceId: RESOURCE_ID, timeZone: zone, zone, slots }));
    }
    if (url.pathname === `/public/v1/pages/${KEY}/requests`) {
      const body = route.request().postData() ?? "";
      posted.push(body);
      const { startsAt } = JSON.parse(body) as { startsAt: string };
      const endsAt = new Date(Date.parse(startsAt) + 3_600_000).toISOString();
      return route.fulfill(jsonResp(201, { requestId: REQUEST_ID, status: "confirmed", resourceId: RESOURCE_ID, startsAt, endsAt }));
    }
    return route.fulfill({ status: 404, body: "" });
  });
}

test.describe("visitor in another zone", () => {
  test.use({ timezoneId: "America/Los_Angeles" });
  test("shows business times with the visitor's time under each, and a ten-digit US phone books as +1", async ({ page }) => {
    const posted: string[] = [];
    await page.clock.setFixedTime(WINTER);
    await serve(page, "America/Chicago", posted);
    await page.goto(`${BOOKER_ORIGIN}/book/${KEY}`);
    await expect(page.getByText("Times are in Central Time (Chicago), local time for Ironside Strength.")).toBeVisible();
    await expect(page.getByText("America/Chicago")).toHaveCount(0);
    await page.getByRole("button", { name: /3 times$/ }).first().click();
    await expect(page.getByText(
      "Times are in Central Time (Chicago), local time for Ironside Strength. Your time is shown under each one.",
    )).toBeVisible();
    const first = page.locator(".booker-grid button").first();
    await expect(first).toContainText("9:00 AM");
    await expect(first).toContainText("7:00 AM your time");
    await first.click();
    await expect(page.locator(".booker-summary")).toContainText("9:00 AM – 10:00 AM Central Time (Chicago)");
    await expect(page.locator(".booker-summary")).toContainText("7:00 AM your time");
    await expect(page.getByText("For example (555) 555-0123.", { exact: false })).toBeVisible();
    await fillBookerDetails(page, "Dana Ruiz", "dana.ruiz@example.com", { phone: "(312) 555-0142", submit: true });
    await expect(page.getByRole("heading", { name: "You're booked" })).toBeVisible();
    expect((JSON.parse(posted[0]!) as { phone: string }).phone).toBe("+13125550142");
  });
});

test.describe("visitor in the business's zone", () => {
  test.use({ timezoneId: "America/Chicago" });
  test("names the zone and adds no second time", async ({ page }) => {
    await page.clock.setFixedTime(WINTER);
    await serve(page, "America/Chicago", []);
    await page.goto(`${BOOKER_ORIGIN}/book/${KEY}`);
    await expect(page.getByText("Times are in Central Time (Chicago), local time for Ironside Strength.")).toBeVisible();
    await page.getByRole("button", { name: /3 times$/ }).first().click();
    await expect(page.locator(".booker-grid button").first()).toHaveText("9:00 AM");
    await expect(page.getByText("your time")).toHaveCount(0);
  });
});

for (const c of [
  { group: "business outside North America", title: "asks for a country code and refuses a bare ten-digit number",
    visitor: "Europe/London", biz: "Europe/London", winter: false, name: "Ada Bell", phone: "2079460000" },
  { group: "visitor outside North America booking a US business", title: "does not read a bare ten-digit number as a US one",
    visitor: "America/Mexico_City", biz: "America/Chicago", winter: true, name: "Luis Ortega", phone: "5512345678" },
] as const) {
  test.describe(c.group, () => {
    test.use({ timezoneId: c.visitor });
    test(c.title, async ({ page }) => {
      const posted: string[] = [];
      if (c.winter) await page.clock.setFixedTime(WINTER);
      await serve(page, c.biz, posted);
      await page.goto(`${BOOKER_ORIGIN}/book/${KEY}`);
      await pickFirstTime(page);
      await expect(page.getByText("Start with + and your country code.", { exact: c.winter })).toBeVisible();
      const email = `${c.name.toLowerCase().replace(" ", ".")}@example.com`;
      await fillBookerDetails(page, c.name, email, { phone: c.phone, submit: true });
      await expect(page.getByText(
        "Please enter a full phone number with area code, or start with + and your country code.",
      )).toBeVisible();
      expect(posted).toHaveLength(0);
    });
  });
}
