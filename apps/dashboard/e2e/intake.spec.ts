import { expect, test } from "@playwright/test";
import { findWebsiteBooking, mainNav, region, shot, statusText, tid } from "./helpers";

test("marks website bookings in Calendar and shows the booking page and embed code", async ({ page }, info) => {
  await page.goto("/calendar");
  const card = tid(page, "booking-page");
  await expect(card).toBeVisible();
  await expect(card.getByRole("link", { name: "Open booking page" })).toHaveAttribute("href", /^https:\/\/book\.example\.com\/book\/zsb1_/);
  const code = card.getByLabel("Embed code to paste into your website");
  await expect(code).toHaveValue(/data-zs-booking=/);
  await card.getByRole("button", { name: "Plain iframe" }).click();
  await expect(code).toHaveValue(/<iframe /);

  const row = await findWebsiteBooking(page, "Linnea Castellanos");
  await expect(tid(row, "website-badge")).toHaveText("Website");
  await expect(row.getByText("Showroom appointment", { exact: true })).toBeVisible();
  await shot(page, "19-calendar-website", info.project.name);
});

test("links one possible match, keeps another apart, and both leave the review list", async ({ page }, info) => {
  await page.goto("/customers");
  const panel = region(page, "Website bookings to review");
  await expect(tid(panel, "website-request")).toHaveCount(2);
  await shot(page, "20-website-requests", info.project.name);

  const okafor = tid(panel, "website-request").filter({ hasText: "M. Okafor" });
  await okafor.getByRole("button", { name: "Same person as Marguerite Okafor" }).click();
  await expect(statusText(page, "Linked the booking to Marguerite Okafor.")).toBeVisible();
  await expect(okafor).toHaveCount(0);

  const teo = tid(panel, "website-request").filter({ hasText: "Teo Lindqvist" });
  await expect(teo.getByRole("button", { name: /^Same person as / })).toHaveCount(2);
  await teo.getByRole("button", { name: "Different person" }).click();
  await expect(statusText(page, "Kept Teo Lindqvist apart from your customers.")).toBeVisible();
  await expect(panel).toHaveCount(0);

  await mainNav(page).getByRole("link", { name: "Calendar" }).click();
  await expect(tid(await findWebsiteBooking(page, "Marguerite Okafor"), "website-badge")).toHaveText("Website");
});
