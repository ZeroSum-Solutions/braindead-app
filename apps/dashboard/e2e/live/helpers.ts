import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { expect, type APIRequestContext, type FrameLocator, type Page } from "@playwright/test";
import { clickBtn, openAccountMenu, region, tid } from "../helpers";
import { LIVE } from "./env";

export const LIVE_PREFIX = "live-";

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
export const apiError = (code: string, details: Record<string, unknown> = {}) => ({ error: { code, message: "x", details } });
export const errCode = async (r: { json(): Promise<unknown> }) => ((await r.json()) as { error: { code: string } }).error.code;
export const hasAuthCookie = async (p: Page) => (await p.context().cookies()).some((c) => c.name.startsWith("zs-auth"));
export const clickSignOut = async (p: Page) => { await openAccountMenu(p); await p.getByRole("menuitem", { name: "Sign out" }).click(); };
export const pipeAlert = (p: Page) => region(p, "Pipeline").getByRole("alert");
export const waitDeals = (p: Page) =>
  p.waitForResponse((r) => r.request().method() === "GET" && r.url().startsWith(`${LIVE.webUrl}/api/v1/crm/deals`));

export const bindPort = (port = 0) => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once("error", () => reject(new Error(port ? `Port ${port} is in use. Stop whatever runs there and retry.` : "no port")));
  s.listen(port, "127.0.0.1", () => {
    const addr = s.address();
    s.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
  });
});

export async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  const sig = (s: NodeJS.Signals) => { try { process.kill(-child.pid!, s); } catch { /* gone */ } };
  sig("SIGTERM");
  const timer = setTimeout(() => sig("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
}

export async function bookingKey(page: Page, checkEmbed = false): Promise<string> {
  await page.goto("/calendar");
  const card = tid(page, "booking-page");
  const href = (await card.getByRole("link", { name: "Open booking page" }).getAttribute("href")) ?? "";
  expect(href.startsWith(`${LIVE.apiUrl}/book/zsb1_`)).toBe(true);
  if (checkEmbed) {
    await expect(card.getByLabel("Embed code to paste into your website")).toHaveValue(new RegExp(`${LIVE.apiUrl}/embed\\.js`));
  }
  return new URL(href).pathname.split("/").at(-1)!;
}

export async function bookPublicSlot(
  scope: Page | FrameLocator, name: string, email: string, opts: { notes?: string; updates?: boolean } = {},
) {
  await expect(scope.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  await scope.getByRole("button", { name: /\d+ times?$/ }).first().click();
  await scope.locator(".booker-grid button").first().click();
  await expect(scope.getByRole("heading", { name: "Your details" })).toBeVisible();
  await scope.getByLabel("Name", { exact: true }).fill(name);
  await scope.getByLabel("Email", { exact: true }).fill(email);
  if (opts.notes !== undefined) await scope.getByLabel("Notes (optional)").fill(opts.notes);
  if (opts.updates) await scope.getByLabel("Email me updates").check();
  await scope.getByRole("button", { name: "Confirm booking" }).click();
  await expect(scope.getByRole("heading", { name: "You're booked" })).toBeVisible();
}

export async function requestSignInLink(page: Page, email: string) {
  await page.getByLabel("Email").fill(email);
  await clickBtn(page, "Email me a sign-in link");
  await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeVisible();
}

export async function postAsOther(request: APIRequestContext, path: string, data: unknown) {
  const token = process.env.ZS_LIVE_OTHER_TOKEN;
  if (!token) throw new Error("Run through e2e:live so global setup can mint the tokens");
  return request.post(`${LIVE.apiUrl}${path}`, { headers: { ...bearer(token), "Idempotency-Key": randomUUID() }, data });
}

export async function findDeal(request: APIRequestContext, title: string) {
  const res = await request.get(`${LIVE.apiUrl}/v1/crm/deals?limit=100`, { headers: bearer(process.env.ZS_LIVE_OTHER_TOKEN!) });
  expect(res.ok()).toBe(true);
  type Deal = { id: string; title: string; pipelineId: string; stageId: string; revision: number };
  const deal = ((await res.json()) as { items: Deal[] }).items.find((item) => item.title === title);
  if (!deal) throw new Error(`No seeded deal "${title}"`);
  return deal;
}
