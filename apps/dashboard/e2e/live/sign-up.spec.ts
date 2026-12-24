// A new owner signs up by email and lands on setup (docs/requirements/sign-up.md SU-2, SU-6, SU-11), against the real API and worker.
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import pg from "pg";
import { clickBtn, clickLnk, expectGone, h1, seriousAxe, shot, tid } from "../helpers";
import { LIVE } from "./env";
import { expect, lastSignInLink, ownerEmail, test } from "./fixtures";
import { clickSignOut, LIVE_PREFIX, requestSignInLink } from "./helpers";

const newEmail = () => `owner-${randomUUID().slice(0, 8)}@sign-up.example`;
async function rows<T extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: process.env.ZS_LIVE_RESET_DB_URL! });
  await client.connect();
  try { return (await client.query<T>(sql, params)).rows; } finally { await client.end(); }
}
const tenantsOf = (email: string) => rows<{ name: string; free: boolean; role: string; revision: number; bound: boolean }>(
  `SELECT t.name, p.free_tier AS free, m.role, b.revision, m.user_id IS NOT NULL AS bound FROM public.tenant_members m
   JOIN public.tenants t USING (tenant_id) JOIN public.tenant_plans p USING (tenant_id) JOIN public.business_profiles b USING (tenant_id)
   WHERE lower(m.email) = $1`, [email]);
const workerDown = async (is: boolean) =>
  expect((await fetch(`${process.env.ZS_LIVE_SIGN_UP_WORKER_URL}/__test/down?is=${is ? 1 : 0}`)).status).toBe(204);
/** How often the page asked the server to start the business. */
function countStarts(page: Page): () => number {
  let starts = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/api/sign-up/finish") starts += 1; });
  return () => starts;
}
async function askToSignUp(page: Page, email: string): Promise<string> {
  await page.getByLabel("Email").fill(email);
  await clickBtn(page, "Email me a sign-up link");
  await expect(h1(page, "Check your email")).toBeVisible();
  const link = await lastSignInLink(email);
  expect(link, "a link for the new address").not.toBeNull();
  return link!;
}

// Every request of the run comes from one address, and phone and desktop share the database, so each test starts at zero.
test.beforeEach(async () => { await rows("DELETE FROM public.rate_limit_buckets", []); });
test.afterEach(() => workerDown(false));

test("a new address signs up and lands on setup as the owner of a new business", async ({ anonymousPage: page }, info) => {
  const email = newEmail();
  await page.goto("/sign-in");
  await clickLnk(page, "Sign up", true);
  await expect(h1(page, "Sign up")).toBeVisible();
  expect(await seriousAxe(page)).toEqual([]);
  await shot(page, "20-sign-up", info.project.name, LIVE_PREFIX);
  const link = await askToSignUp(page, email), starts = countStarts(page);
  expect(await tenantsOf(email), "no tenant before the link is used").toEqual([]);

  await page.goto(link);
  await expect(page).toHaveURL(`${LIVE.webUrl}/setup`);
  await expect(h1(page, "Setup")).toBeVisible();
  await expect(page.getByRole("banner")).toContainText("My business");
  await shot(page, "21-sign-up-setup", info.project.name, LIVE_PREFIX);
  expect(starts()).toBe(1);
  expect(await tenantsOf(email)).toEqual([{ name: "My business", free: true, role: "owner", revision: 1, bound: true }]);

  // The next sign-in is an ordinary one, and opens the same business.
  await clickSignOut(page);
  await expect(h1(page, "You are signed out")).toBeVisible();
  await page.goto("/sign-in");
  await requestSignInLink(page, email);
  await page.goto((await lastSignInLink(email))!);
  await expect(page).toHaveURL(`${LIVE.webUrl}/`);
  await expect(tid(page, "setup-line")).toContainText("isn't set up yet");
  expect(await tenantsOf(email)).toHaveLength(1);
});

test("a sign-up the server could not finish is finished from the page, once", async ({ anonymousPage: page }, info) => {
  const email = newEmail();
  await page.goto("/sign-up");
  const link = await askToSignUp(page, email), starts = countStarts(page);
  await workerDown(true);
  await page.goto(link);
  await expect(h1(page, "Your business is not ready yet")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "try again in a moment" })).toBeVisible();
  expect([starts(), await tenantsOf(email)]).toEqual([1, []]);
  expect(await seriousAxe(page)).toEqual([]);
  await shot(page, "22-sign-up-unfinished", info.project.name, LIVE_PREFIX);
  await workerDown(false);
  await clickBtn(page, "Finish signing up");
  await expect(page).toHaveURL(`${LIVE.webUrl}/setup`);
  await expect(h1(page, "Setup")).toBeVisible();
  expect([starts(), (await tenantsOf(email)).length]).toEqual([2, 1]);
  await page.goBack();
  await expectGone(tid(page, "start-business"));
});

test("a person who has a business signs in, and one invited elsewhere is told so", async ({ anonymousPage: page }, info) => {
  test.skip(info.project.name !== "desktop", "Same screens as above; one project is enough");
  await page.goto("/sign-up");
  await page.goto(await askToSignUp(page, ownerEmail()));
  await expect(h1(page, "This week")).toBeVisible();
  await clickSignOut(page);
  await expect(h1(page, "You are signed out")).toBeVisible();

  const invited = newEmail();
  await rows(`INSERT INTO public.tenant_members (tenant_id, id, email, role, invited_by, created_at, updated_at)
    SELECT tenant_id, gen_random_uuid(), $1, 'staff', user_id, now(), now() FROM public.tenant_members WHERE lower(email) = $2`, [invited, ownerEmail()]);
  await page.goto("/sign-up");
  await page.goto(await askToSignUp(page, invited));
  await expect(page).toHaveURL(`${LIVE.webUrl}/sign-up?error=email_in_use`);
  await expect(page.getByRole("alert").filter({ hasText: "already belongs to another business" })).toBeVisible();
  expect((await page.context().cookies()).filter((c) => c.name.startsWith("zs-auth"))).toEqual([]);
  await rows("DELETE FROM public.tenant_members WHERE email = $1", [invited]);
  await expectGone(tid(page, "start-business"));
});

test("says when an address has asked too often, and sends no link", async ({ anonymousPage: page }, info) => {
  test.skip(info.project.name !== "phone", "Same screens as above; one project is enough");
  for (let i = 0; i < 5; i += 1) {
    const res = await page.request.post(`${LIVE.webUrl}/api/sign-up`, { headers: { Origin: LIVE.webUrl }, data: { email: newEmail() } });
    expect(res.status()).toBe(204);
  }
  const email = newEmail();
  await page.goto("/sign-up");
  await page.getByLabel("Email").fill(email);
  await clickBtn(page, "Email me a sign-up link");
  await expect(page.getByRole("alert").filter({ hasText: /Too many requests\. Wait (59|60) minutes, then try again\./ })).toBeVisible();
  expect(await lastSignInLink(email)).toBeNull();
});
