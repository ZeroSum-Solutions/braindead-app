// The field for a tester code on the plan page (plans.md PL-29), on the demo adapter. e2e/live has the same against the real API.
import { expect, test, type Page } from "@playwright/test";
import {
  btn, clickBtn, expectAlert, expectFetched, expectGone, expectStatus, expectWriteOutcomes, OFFLINE_MSG, region, seriousAxe, shot, writes,
} from "./helpers";

const [OP, CODE] = ["plan.tester_code.redeem", "demq-tester-cqde-24"];
const openFree = async (page: Page, options: { unpaid?: boolean } = {}) => {
  await page.goto("/account/plan"); await expect(page.getByText("Studio plan")).toBeVisible();
  await page.evaluate(async (o) => { window.__zsDemo!.setFreePlan(o); await window.__zsQueryClient!.invalidateQueries(); }, options);
  await page.getByText("I have a tester code").click();
  return page.getByLabel("Tester code");
};
const included = (page: Page) => page.getByRole("heading", { name: "Included plan: Solo" });

test("refuses a wrong code, uses the right one, and moves the focus to the plan it gave", async ({ page }, info) => {
  const code = await openFree(page), section = region(page, "Choose a plan");
  const use = async (text: string) => { await code.fill(text); await clickBtn(page, "Use the code"); };
  await use("not a code"); await expect(code).toHaveAccessibleDescription(/and never 0, 1, I or O\.$/);
  expect(await writes(page, OP)).toEqual([]);
  await use("ABCD-EFGH-JKLM-NPQR"); await expectAlert(section, "This code does not work for your account.", true);
  await shot(page, "tester-code-refused", info.project.name); expect(await seriousAxe(page)).toEqual([]);
  await use(CODE);
  await expectStatus(page, /^Your business has Solo until .+\. Nothing is charged\.$/);
  await expect(included(page)).toBeFocused();
  await expectGone(page.getByText("I have a tester code"));
  await expect(btn(section, "Choose Pro")).toBeVisible();
  await expectWriteOutcomes(page, OP, ["rejected", "applied"], false);
});

test("keeps what was typed when the answer and the next read are lost, and sends the same request again", async ({ page }) => {
  const code = await openFree(page);
  await page.evaluate(() => window.__zsDemo!.loseNextResponse({ goOffline: true }));
  await code.fill(CODE); await clickBtn(page, "Use the code");
  await expectAlert(region(page, "Choose a plan"), OFFLINE_MSG, true);
  await expectFetched(page); await expect(code).toHaveValue(CODE);
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(page, "Use the code");
  await expect(included(page)).toBeFocused();
  await expectWriteOutcomes(page, OP, ["applied", "replayed"], true);
});

test("does not tell a business with an unpaid plan that nothing is charged", async ({ page }) => {
  const code = await openFree(page, { unpaid: true });
  await code.fill(CODE); await clickBtn(page, "Use the code");
  await expectStatus(page, /^Your business has Solo until [^.]+\.$/);
  await expect(included(page)).toBeFocused();
  await expect(page.getByRole("main")).not.toContainText("Nothing is charged");
});
