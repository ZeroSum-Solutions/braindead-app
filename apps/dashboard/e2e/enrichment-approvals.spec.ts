import { expect, test, type Page } from "@playwright/test";
import { actAs, btn, clickBtn, clickLnk, expectGone, expectIdle, expectStoppedTab, h1, region, tid, writes } from "./helpers";

async function openReview(page: Page) {
  await page.goto("/customers");
  await clickLnk(page, /Company details to review/);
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
    const b = btn(page, c.btn);
    await b.click();
    await expectGone(b);
    if (!c.hidden) await expectGone(region(page, c.person).getByText(c.visible));
    expect([(await writes(page, c.op)).length, (await writes(page, c.otherOp)).length]).toEqual([1, 0]);
    await clickLnk(region(page, c.person), c.person);
    await expect(h1(page, c.person)).toBeVisible();
    await expect(companyCard(page).getByText(c.visible)).toBeVisible();
    if (c.hidden) await expectGone(companyCard(page).getByText(c.hidden));
  });
}

test("an owner approves two selected details together", async ({ page }) => {
  await openReview(page);
  const rows = tid(page, "enrichment-proposal");
  const before = await rows.count();
  await page.getByRole("checkbox", { name: "Select Industry for Colm Brennan" }).check();
  await page.getByRole("checkbox", { name: "Select Founded for Celeste Vandermeer" }).check();
  await expect(page.getByText("2 selected")).toBeVisible();
  await clickBtn(page, "Approve selected");
  await expect(rows).toHaveCount(before - 2);
  await expectGone(btn(page, "Approve Industry for Colm Brennan"), btn(page, "Approve Founded for Celeste Vandermeer"));
  expect(await writes(page, "enrichment.proposal.approve")).toHaveLength(2);
  await expect(page.getByText("Select details to decide them together.")).toBeVisible();
});

test("a tab whose company changed decides nothing, and leaves no message about a customer", async ({ page }) => {
  await openReview(page);
  await page.evaluate(() => window.__zsDemo!.signInElsewhere());
  await clickBtn(page, "Approve Company for Colm Brennan");
  await expectStoppedTab(page);
  expect(await writes(page, "enrichment.proposal.approve")).toEqual([]);
});

test("staff read the list but are not offered a decision", async ({ page }) => {
  await openReview(page);
  await actAs(page, "staff");
  await expect(page.getByText(/An owner approves or rejects each detail/)).toBeVisible();
  await expect(region(page, "Colm Brennan").getByText("Brennan Studio")).toBeVisible();
  await expectGone(btn(page, /^Approve/), btn(page, /^Reject/), page.getByRole("checkbox"));
});
