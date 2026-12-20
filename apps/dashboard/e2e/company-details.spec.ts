import { expect, test, type Page } from "@playwright/test";
import { actAs, btn, clickBtn, expectGone, h1, openAddCustomer, region, writes } from "./helpers";

const card = (page: Page) => region(page, "Company details");
async function addCustomer(page: Page, name: string, email: string) {
  await page.goto("/customers");
  await clickBtn(await openAddCustomer(page, name, email), "Save customer");
  await expect(h1(page, name)).toBeVisible();
}

test("an owner looks up a company and sees the answer on the customer page", async ({ page }) => {
  await addCustomer(page, "Sam Buyer", "sam.buyer@acme-widgets.example");
  await expect(card(page).getByText(/Look up the company behind this customer/)).toBeVisible();
  await clickBtn(card(page), "Look up company");
  await expect(card(page).getByText("No company details found for this address.")).toBeVisible();
  const log = await writes(page, "enrichment.request");
  expect(log).toHaveLength(1);
  expect(log[0]!.payload).toEqual({ contactId: expect.any(String) });
});

test("a free-mail customer is refused in plain words", async ({ page }) => {
  await addCustomer(page, "Pat Personal", "pat.personal@gmail.com");
  await clickBtn(card(page), "Look up company");
  await expect(card(page).getByText(/no company email address/)).toBeVisible();
});

test("staff read the card but are not offered the lookup", async ({ page }) => {
  await addCustomer(page, "Sam Staffview", "sam.staffview@acme-widgets.example");
  await actAs(page, "staff");
  await expect(card(page).getByText(/An owner can look them up/)).toBeVisible();
  await expectGone(btn(card(page), "Look up company"));
});
