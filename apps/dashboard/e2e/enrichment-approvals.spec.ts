import { expect, test, type Page } from "@playwright/test";
import { actAs, expectIdle, h1, region, tid, writes } from "./helpers";

// enrichment.md E-14 on the demo adapter.
async function openReview(page: Page) {
  await page.goto("/customers");
  await page.getByRole("link", { name: /Company details to review/ }).click();
  await expect(h1(page, "Company details to review")).toBeVisible();
  await expectIdle(page);
}
const companyCard = (page: Page) => region(page, "Company details");

for (const c of [
  { name: "an owner approves one detail and it reaches the customer's company details",
    btn: "Approve Company for Colm Brennan", op: "enrichment.proposal.approve", otherOp: "enrichment.proposal.reject",
    person: "Colm Brennan", visible: "Brennan Studio", hidden: null },
  { name: "an owner rejects one detail and the customer keeps the old value",
    btn: "Reject Industry for Celeste Vandermeer", op: "enrichment.proposal.reject", otherOp: "enrichment.proposal.approve",
    person: "Celeste Vandermeer", visible: "Art dealer", hidden: "Fine art advisory" },
] as const) {
  test(c.name, async ({ page }) => {
    await openReview(page);
    const btn = page.getByRole("button", { name: c.btn });
    await btn.click();
    await expect(btn).toHaveCount(0);
    if (!c.hidden) await expect(region(page, c.person).getByText(c.visible)).toHaveCount(0);
    expect(await writes(page, c.op)).toHaveLength(1);
    expect(await writes(page, c.otherOp)).toHaveLength(0);
    await region(page, c.person).getByRole("link", { name: c.person }).click();
    await expect(h1(page, c.person)).toBeVisible();
    await expect(companyCard(page).getByText(c.visible)).toBeVisible();
    if (c.hidden) await expect(companyCard(page).getByText(c.hidden)).toHaveCount(0);
  });
}

test("an owner approves two selected details together", async ({ page }) => {
  await openReview(page);
  const rows = tid(page, "enrichment-proposal");
  const before = await rows.count();
  await page.getByRole("checkbox", { name: "Select Industry for Colm Brennan" }).check();
  await page.getByRole("checkbox", { name: "Select Founded for Celeste Vandermeer" }).check();
  await expect(page.getByText("2 selected")).toBeVisible();
  await page.getByRole("button", { name: "Approve selected" }).click();
  await expect(rows).toHaveCount(before - 2);
  await expect(page.getByRole("button", { name: "Approve Industry for Colm Brennan" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Approve Founded for Celeste Vandermeer" })).toHaveCount(0);
  expect(await writes(page, "enrichment.proposal.approve")).toHaveLength(2);
  await expect(page.getByText("Select details to decide them together.")).toBeVisible();
});

test("staff read the list but are not offered a decision", async ({ page }) => {
  await openReview(page);
  await actAs(page, "staff");
  await expect(page.getByText(/An owner approves or rejects each detail/)).toBeVisible();
  await expect(region(page, "Colm Brennan").getByText("Brennan Studio")).toBeVisible();
  for (const l of [/^Approve/, /^Reject/]) await expect(page.getByRole("button", { name: l })).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
});
