import { expect, test, type Page } from "@playwright/test";
import { actAs, h1, openAddCustomer, region, writes } from "./helpers";

// enrichment.md E-4, E-17 on the demo adapter.
const card = (page: Page) => region(page, "Company details");
async function addCustomer(page: Page, name: string, email: string) {
  await page.goto("/customers");
  await (await openAddCustomer(page, name, email)).getByRole("button", { name: "Save customer" }).click();
  await expect(h1(page, name)).toBeVisible();
}

test("an owner looks up a company and sees the answer on the customer page", async ({ page }) => {
  await addCustomer(page, "Sam Buyer", "sam.buyer@acme-widgets.example");
  await expect(card(page).getByText(/Look up the company behind this customer/)).toBeVisible();
  await card(page).getByRole("button", { name: "Look up company" }).click();
  await expect(card(page).getByText("No company details found for this address.")).toBeVisible();
  const log = await writes(page, "enrichment.request");
  expect(log).toHaveLength(1);
  expect(log[0]!.payload).toEqual({ contactId: expect.any(String) });
});

test("a free-mail customer is refused in plain words", async ({ page }) => {
  await addCustomer(page, "Pat Personal", "pat.personal@gmail.com");
  await card(page).getByRole("button", { name: "Look up company" }).click();
  await expect(card(page).getByText(/no company email address/)).toBeVisible();
});

test("staff read the card but are not offered the lookup", async ({ page }) => {
  await addCustomer(page, "Sam Staffview", "sam.staffview@acme-widgets.example");
  await actAs(page, "staff");
  await expect(card(page).getByText(/An owner can look them up/)).toBeVisible();
  await expect(card(page).getByRole("button", { name: "Look up company" })).toHaveCount(0);
});
