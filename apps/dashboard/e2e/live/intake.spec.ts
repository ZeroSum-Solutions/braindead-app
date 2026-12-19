import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { findWebsiteBooking, navTo, region, shot, statusText, tid, viewportShot } from "../helpers";
import { LIVE } from "./env";
import { expect, test } from "./fixtures";
import { bookingKey, bookPublicSlot, LIVE_PREFIX } from "./helpers";

async function serveClientSite(html: string) {
  const server = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

test("books through the widget on a client's site, then the owner links the possible match", async ({ page, context }, info) => {
  const key = await bookingKey(page, true);
  const forged = `${key.slice(0, -2)}${key.at(-2) === "A" ? "B" : "A"}${key.at(-1)}`;
  for (const p of [`/book/${forged}`, `/public/v1/pages/${forged}`]) {
    expect((await page.request.get(`${LIVE.apiUrl}${p}`)).status()).toBe(404);
  }

  const site = await context.newPage();
  const clientSite = await serveClientSite(`<!doctype html><html lang="en"><head><title>Halden &amp; Rowe</title></head><body>
    <h1>Halden &amp; Rowe</h1><div data-zs-booking="${key}"></div><script src="${LIVE.apiUrl}/embed.js" async></script></body></html>`);
  try {
    await site.goto(clientSite.url);
    const widget = site.frameLocator(`iframe[src^="${LIVE.apiUrl}/book/${key}"]`);
    await bookPublicSlot(widget, "M. Ashby", "maren.ashby@example.com", { updates: true });
    expect(await site.locator("iframe").evaluate((f) => f.getBoundingClientRect().height)).toBeGreaterThanOrEqual(320);
    await viewportShot(site, "19-widget-booked", info.project.name, LIVE_PREFIX);
  } finally {
    await site.close();
    await clientSite.close();
  }

  await page.reload();
  await expect(tid(await findWebsiteBooking(page, "M. Ashby"), "website-badge")).toHaveText("Website · to review");
  await shot(page, "20-calendar-website", info.project.name, LIVE_PREFIX);

  await navTo(page, "Customers");
  const request = tid(region(page, "Website bookings to review"), "website-request").filter({ hasText: "M. Ashby" });
  await expect(request).toBeVisible();
  await shot(page, "21-website-requests", info.project.name, LIVE_PREFIX);
  await request.getByRole("button", { name: "Same person as Maren Ashby" }).click();
  await expect(statusText(page, "Linked the booking to Maren Ashby.")).toBeVisible();
  await expect(request).toHaveCount(0);

  await page.route("**/api/v1/booking/bookings**", async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await navTo(page, "Calendar");
  await expect(tid(await findWebsiteBooking(page, "Maren Ashby"), "website-badge")).toHaveText("Website");
});
