import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { LIVE } from "./env";
import { requestSignInLink } from "./helpers";
import { resetLiveRows } from "./reset";

function liveSetting(name: "ZS_LIVE_AUTH_URL" | "ZS_LIVE_OWNER_EMAIL"): string {
  const value = process.env[name];
  if (!value) throw new Error(`Run through e2e:live so global setup can set ${name}`);
  return value;
}

export const STAFF_EMAIL = "staff@example.com";
export const ownerEmail = () => liveSetting("ZS_LIVE_OWNER_EMAIL");

export async function lastSignInLink(email = ownerEmail()): Promise<string | null> {
  const res = await fetch(`${liveSetting("ZS_LIVE_AUTH_URL")}/__test/last-link?email=${encodeURIComponent(email)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`The fake Supabase Auth answered ${res.status}`);
  return ((await res.json()) as { link: string }).link;
}

export async function signInThroughPage(page: Page, next = "/", email = ownerEmail()) {
  const before = await lastSignInLink(email);
  await page.goto(next === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next)}`);
  await requestSignInLink(page, email);
  const link = await lastSignInLink(email);
  expect(link, "a new sign-in link").not.toBe(before);
  await page.goto(link!);
  await page.waitForURL((url) => url.pathname === next);
}

export async function signInRequest(request: APIRequestContext) {
  const res = await request.post(`${LIVE.webUrl}/api/sign-in`, { headers: { Origin: LIVE.webUrl }, data: { email: ownerEmail() } });
  expect(res.status()).toBe(204);
  const opened = await request.get((await lastSignInLink())!, { maxRedirects: 0 });
  expect(opened.status()).toBe(303);
  expect(opened.headers()["location"]).toBe("/");
}

export const test = base.extend<{ seededRows: void; anonymousPage: Page }>({
  seededRows: [async ({}, use) => { await resetLiveRows(); await use(); }, { auto: true }],
  page: async ({ page }, use) => { await signInThroughPage(page); await use(page); },
  anonymousPage: async ({ context }, use) => { await use(await context.newPage()); },
});

export { expect } from "@playwright/test";
