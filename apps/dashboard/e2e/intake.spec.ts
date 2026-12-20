import { expect, test } from "@playwright/test";
import { btn, clickAndStatus, clickBtn, clickLnk, expectGone, findWebsiteBooking, lnk, mainNav, region, shot, tid } from "./helpers";

test("marks website bookings in Calendar and shows the booking page and embed code", async ({ page }, info) => {
  await page.goto("/calendar");
  const card = tid(page, "booking-page");
  await expect(card).toBeVisible();
  await expect(lnk(card, "Open booking page")).toHaveAttribute("href", /^https:\/\/book\.example\.com\/book\/zsb1_/);
  const code = card.getByLabel("Embed code to paste into your website");
  await expect(code).toHaveValue(/data-zs-booking=/);
  await clickBtn(card, "Plain iframe");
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
  await clickAndStatus(page, okafor, "Same person as Marguerite Okafor", "Linked the booking to Marguerite Okafor.");
  await expectGone(okafor);

  const teo = tid(panel, "website-request").filter({ hasText: "Teo Lindqvist" });
  await expect(btn(teo, /^Same person as /)).toHaveCount(2);
  await clickAndStatus(page, teo, "Different person", "Kept Teo Lindqvist apart from your customers.");
  await expectGone(panel);

  await clickLnk(mainNav(page), "Calendar");
  await expect(tid(await findWebsiteBooking(page, "Marguerite Okafor"), "website-badge")).toHaveText("Website");
});
