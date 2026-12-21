import { readFileSync } from "node:fs";
import { expect, type Frame, type Page, type Route } from "@playwright/test";

export const BOOKER_ORIGIN = "https://book.test";
export const BOOKER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors *";

export const makeBookerKey = (seed: string) => `zsb1_${seed.repeat(13).slice(0, 64)}`;
export const bookerAsset = (name: string) => readFileSync(new URL(`../../api/static/${name}`, import.meta.url), "utf8");
export const jsonResp = (status: number, body: unknown) => ({
  status, contentType: "application/json", body: JSON.stringify(body),
});
export const expectHeading = (s: Page | Frame, name: string | RegExp) => expect(s.getByRole("heading", { name })).toBeVisible();

export function slotsAfter(
  from: string | Date, hours: number[], offsets: number[], durationMs: number,
  opts: { taken?: ReadonlySet<string>; localStart?: boolean } = {},
) {
  const day = new Date(from);
  day.setUTCHours(0, 0, 0, 0);
  return offsets.flatMap((offset) => hours.flatMap((hour) => {
    const start = new Date(day.getTime() + offset * 86_400_000 + hour * 3_600_000);
    const startsAt = start.toISOString();
    if (opts.taken?.has(startsAt)) return [];
    const endsAt = new Date(start.getTime() + durationMs).toISOString();
    return [opts.localStart ? { startsAt, endsAt, localStart: startsAt.slice(0, 19) } : { startsAt, endsAt }];
  }));
}

export function routeBooker(
  page: Page, key: string,
  handlers: {
    page: (r: Route, url: URL) => Promise<void>;
    slots: (r: Route, url: URL) => Promise<void>;
    requests?: (r: Route, url: URL) => Promise<void>;
  },
) {
  const staticTypes: Record<string, string> = {
    "/booker.js": "text/javascript; charset=utf-8", "/embed.js": "text/javascript; charset=utf-8", "/booker.css": "text/css; charset=utf-8",
  };
  return page.route(`${BOOKER_ORIGIN}/**`, (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (p === `/book/${key}`) {
      return route.fulfill({
        status: 200, contentType: "text/html; charset=utf-8",
        headers: { "Content-Security-Policy": BOOKER_CSP }, body: bookerAsset("book.html"),
      });
    }
    if (staticTypes[p]) return route.fulfill({ contentType: staticTypes[p], body: bookerAsset(p.slice(1)) });
    if (p === `/public/v1/pages/${key}`) return handlers.page(route, url);
    if (p === `/public/v1/pages/${key}/slots`) return handlers.slots(route, url);
    if (handlers.requests && p === `/public/v1/pages/${key}/requests` && route.request().method() === "POST") {
      return handlers.requests(route, url);
    }
    return route.fulfill({ status: 404, body: "" });
  });
}

export async function pickFirstTime(page: Page, timeIndex = 0) {
  await expectHeading(page, "Pick a day");
  await page.getByRole("button", { name: /\d+ times?$/ }).first().click();
  await page.locator(".booker-grid button").nth(timeIndex).click();
  await expectHeading(page, "Your details");
}

export async function fillBookerDetails(
  page: Page, name: string, email: string, opts: { phone?: string; updates?: boolean; submit?: boolean } = {},
) {
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email", { exact: true }).fill(email);
  if (opts.phone !== undefined) await page.getByLabel("Phone (optional)").fill(opts.phone);
  if (opts.updates) await page.getByLabel("Email me updates").check();
  if (opts.submit) await page.getByRole("button", { name: "Confirm booking" }).click();
}
