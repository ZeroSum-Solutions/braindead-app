import { expect, test, type Page } from "@playwright/test";
import { h1, openAccountMenu } from "./helpers";

test.describe("offline", () => {
  test.use({ serviceWorkers: "allow" });
  async function installWorker(page: Page) {
    await page.goto("/");
    await expect(h1(page, "This week")).toBeVisible();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30_000 });
  }
  const cachedPaths = (page: Page) => page.evaluate(async () => {
    const out: string[] = [];
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) out.push(new URL(r.url).pathname);
    return out;
  });

  test("opens styled and working offline after one visit", async ({ page, context }) => {
    await installWorker(page);
    const look = () => page.evaluate(() => {
      const [m, b] = [getComputedStyle(document.querySelector("main")!), getComputedStyle(document.body)];
      return { maxWidth: m.maxWidth, paddingTop: m.paddingTop, font: b.fontFamily, background: b.backgroundColor };
    });
    const online = await look();
    const cached = await cachedPaths(page);
    expect(cached.some((p) => p.startsWith("/_next/static/") && p.endsWith(".css")), "stylesheet cached").toBe(true);
    expect(cached.some((p) => p.startsWith("/_next/static/chunks/")), "scripts cached").toBe(true);
    await context.setOffline(true);
    await page.reload();
    await expect(h1(page, "This week")).toBeVisible();
    expect(await look()).toEqual(online);
    await openAccountMenu(page);
    await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible();
    await context.setOffline(false);
  });

  test("never stores /api responses, even ones that look cacheable", async ({ page, context }) => {
    await context.route("**/api/v1/**", (route) => route.fulfill({
      status: 200, contentType: "application/json", headers: { "Cache-Control": "public, max-age=31536000" },
      body: JSON.stringify({ items: [] }),
    }));
    await installWorker(page);
    expect(await page.evaluate(async () => (await fetch("/api/v1/booking/resources")).status)).toBe(200);
    expect((await cachedPaths(page)).filter((p) => p.startsWith("/api/") || p.startsWith("/v1/"))).toEqual([]);
    await context.unroute("**/api/v1/**");
    await context.setOffline(true);
    expect(await page.evaluate(() => fetch("/api/v1/booking/resources").then((r) => `status ${r.status}`, () => "failed"))).toBe("failed");
    await context.setOffline(false);
  });
});
