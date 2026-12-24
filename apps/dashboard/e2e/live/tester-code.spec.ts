// PL-28 and PL-29 end to end: a fresh business on the Free allowances is refused AI drafts, a tester code allows them,
// and a stranger's code or a used one does nothing.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { TESTER_CODE_ALPHABET, TESTER_CODE_LENGTH } from "@zs/contracts";
import { clickAndStatus, clickBtn, expectAlert, expectGone, region, shot, sw } from "../helpers";
import { expect, ownerEmail, test } from "./fixtures";
import { liveQuery } from "./reset";

const newCode = () => [...randomBytes(TESTER_CODE_LENGTH)].map((b) => TESTER_CODE_ALPHABET[b % TESTER_CODE_ALPHABET.length]).join("");
const tenantOf = "(SELECT tenant_id FROM tenant_members WHERE email=$1 AND role='owner')";
async function issue(email: string): Promise<string> {
  const code = newCode();
  await liveQuery(`INSERT INTO tester_codes (id, code_hash, bound_email, batch, expires_at, approved_by, created_by, created_at)
    VALUES ($1, $2, $3, 'live-e2e', now() + interval '1 day', 'e2e', 'e2e', now())`,
  [randomUUID(), createHash("sha256").update(code).digest("hex"), email]);
  return code;
}
/** The guard trigger keeps every code; the throwaway database's owner may lift it. */
const clear = async () => {
  await liveQuery(`DELETE FROM tenant_plans WHERE tenant_id=${tenantOf}`, [ownerEmail()]);
  await liveQuery("ALTER TABLE tester_codes DISABLE TRIGGER tester_codes_guard");
  await liveQuery("DELETE FROM tester_codes");
  await liveQuery("ALTER TABLE tester_codes ENABLE TRIGGER tester_codes_guard");
  await liveQuery(`UPDATE agent_settings SET enabled=false WHERE tenant_id=${tenantOf} AND agent_kind='inquiry_followup'`, [ownerEmail()]);
};
test.beforeEach(async () => {
  await clear();
  await liveQuery(`INSERT INTO tenant_plans (tenant_id, free_tier, created_at, updated_at) VALUES (${tenantOf}, true, now(), now())`, [ownerEmail()]);
});
test.afterAll(clear);

test("a business on Free is refused AI drafts until its owner uses a tester code", async ({ page }, info) => {
  const mine = await issue(ownerEmail()), stranger = await issue("someone.else@example.com");
  const form = () => page.locator("form[aria-labelledby=settings-title]");
  const turnOn = async () => {
    await page.goto("/agents");
    if ((await sw(form(), "Draft follow-ups").getAttribute("aria-checked")) !== "true") await sw(form(), "Draft follow-ups").click();
  };
  await turnOn(); await clickBtn(form(), "Save settings");
  await expectAlert(form(), "Your plan's limit is reached. Choose a bigger plan in Account, then Plan.", true);

  await page.goto("/account/plan");
  await expect(region(page, "Choose a plan")).toContainText("AI-drafted replies need a plan.");
  await page.getByText("I have a tester code").click();
  const code = page.getByLabel("Tester code"), use = async (text: string) => { await code.fill(text); await clickBtn(page, "Use the code"); };
  await use("not a code");
  await expect(code).toHaveAccessibleDescription(/A tester code has 16 letters and numbers, and never 0, 1, I or O\./);
  await use(stranger);
  await expectAlert(region(page, "Choose a plan"), "This code does not work for your account.", true);
  await shot(page, "tester-code-refused", info.project.name, "live-");
  await use(` ${mine.toLowerCase().match(/.{4}/g)!.join("-")} `);
  await expect(page.getByRole("status").getByText(/^Your business has Solo until .+\. Nothing is charged\.$/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Included plan: Solo" })).toBeFocused();
  await expect(page.getByText(/^Included until .+ Nothing is charged\. After that you have the free allowances\.$/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Choose a plan" })).toBeVisible();
  await expectGone(page.getByText("I have a tester code"));
  await shot(page, "tester-code-used", info.project.name, "live-");

  await turnOn(); await clickAndStatus(page, form(), "Save settings", "Settings saved.");
  expect(await liveQuery("SELECT bound_email FROM tester_codes WHERE redeemed_at IS NOT NULL")).toEqual([{ bound_email: null }]);
});
