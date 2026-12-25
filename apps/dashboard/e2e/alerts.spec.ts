// Alerts on an owner's phone, with the browser's push parts faked (approvals.md A-18, A-20; ZSB-38).
import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, clickBtn, clickLnk, expectAlert, expectGone, expectIdle, expectNoOverflow, expectStatus, h1, navTo, openAccountItem, openAccountMenu, openPage, seriousAxe, shot, tid, writes,
} from "./helpers";

const KEY = Buffer.from([4, ...Array<number>(64).fill(7)]).toString("base64url");
/** What the person answers, and a push service that always gives the same address. Nothing leaves the page. */
async function fakeBrowser(page: Page, answer: NotificationPermission) {
  await page.addInitScript((reply) => {
    let permission: NotificationPermission = "default", sub: object | null = null;
    const w = window as unknown as { __asked: number }; w.__asked = 0;
    const raw = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
    const pushManager = { getSubscription: async () => sub, subscribe: async (o: { applicationServerKey: string }) => (sub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/demo", options: { applicationServerKey: raw(o.applicationServerKey) },
      unsubscribe: async () => { sub = null; return true; },
      toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/demo", keys: { p256dh: o.applicationServerKey, auth: "A".repeat(22) } }),
    }) };
    Object.defineProperty(window, "Notification", { value: { get permission() { return permission; },
      requestPermission: async () => { w.__asked += 1; return (permission = reply); } } });
    Object.defineProperty(window, "PushManager", { value: class {} });
    Object.defineProperty(navigator, "serviceWorker", { value: { register: async () => undefined, getRegistration: async () => ({ pushManager }),
      ready: Promise.resolve({ pushManager }) } });
    Object.defineProperty(window, "__subscribed", { get: () => sub !== null });
  }, answer);
}
const asked = (page: Page) => page.evaluate(() => (window as unknown as { __asked: number }).__asked);
const offer = (page: Page) => page.evaluate((key) => window.__zsDemo!.offerAlerts(key), KEY);
/** Home writes too: it records that the briefing was shown. */
const alertWrites = async (page: Page) => (await writes(page)).map((w) => w.operation).filter((o) => o.startsWith("alert."));
const homeLine = (page: Page) => tid(page, "home-alerts");
async function homeWithOffer(page: Page) {
  await openPage(page, "/customers", "Customers");
  await offer(page);
  await navTo(page, "Home", "This week");
}

test("an owner turns alerts on and off, and is asked only after the tap", async ({ page }, info) => {
  await fakeBrowser(page, "granted");
  await homeWithOffer(page);
  await expect(homeLine(page)).toHaveText("Alerts are off on this device. Turn on alerts");
  expect(await asked(page)).toBe(0);
  await clickLnk(homeLine(page), "Turn on alerts");
  await expect(h1(page, "Settings")).toBeVisible();
  await expect(tid(page, "alerts-state")).toHaveText("Alerts are off on this device.");
  expect(await asked(page)).toBe(0);
  await page.evaluate(() => window.__zsDemo!.setOffline(true));
  await clickBtn(page, "Turn on alerts");
  await expectAlert(page.locator("#alerts"), "Alerts could not be turned on. Check your connection and try again.");
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(page, "Turn on alerts");
  await expectStatus(page, "Alerts are on for this device.");
  await expect(btn(page, "Turn off alerts")).toBeVisible();
  await expectNoOverflow(page);
  await expectIdle(page); expect(await seriousAxe(page)).toEqual([]);
  await shot(page, "25-alerts", info.project.name);
  await navTo(page, "Home", "This week");
  await expectGone(homeLine(page));
  await openAccountItem(page, "Settings");
  await clickBtn(page, "Turn off alerts");
  await expectStatus(page, "Alerts are off on this device.");
  expect(await alertWrites(page)).toEqual(["alert.device.add", "alert.device.remove"]);
  await navTo(page, "Home", "This week");
  await expect(homeLine(page)).toBeVisible();
});

test("signing out turns alerts off on this phone, and a failed start keeps nothing", async ({ page }) => {
  await fakeBrowser(page, "granted");
  await homeWithOffer(page);
  const subscribed = () => page.evaluate(() => (window as unknown as { __subscribed: boolean }).__subscribed);
  await clickLnk(homeLine(page), "Turn on alerts");
  await page.evaluate(() => window.__zsDemo!.setOffline(true));
  await clickBtn(page, "Turn on alerts");
  await expectAlert(page.locator("#alerts"), /could not be turned on/);
  expect(await subscribed()).toBe(false); // nothing was saved, so nothing is kept
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(page, "Turn on alerts");
  await expectStatus(page, "Alerts are on for this device.");
  expect(await subscribed()).toBe(true);
  await openAccountMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(h1(page, "You are signed out")).toBeVisible();
  await expect.poll(subscribed).toBe(false);
});

test("a refusal leaves the app working, and Home says that alerts are off", async ({ page }) => {
  await fakeBrowser(page, "denied");
  await homeWithOffer(page);
  await clickLnk(homeLine(page), "Turn on alerts");
  await clickBtn(page, "Turn on alerts");
  await expect(tid(page, "alerts-state")).toContainText("This browser blocks alerts from this app. Allow notifications for it");
  await expectGone(btn(page, /alerts$/));
  await expectIdle(page); expect(await seriousAxe(page)).toEqual([]);
  await navTo(page, "Home", "This week");
  await expect(homeLine(page)).toHaveText("Alerts are off on this device. See why");
  expect(await alertWrites(page)).toEqual([]);
  await clickLnk(page, /\d+ approvals? waiting/);
  await clickBtn(tid(page, "approval-card").first(), /^Reject/);
  await expectStatus(page, /^Rejected\./);
});

test("staff, and a server that sends no alerts, see nothing about them", async ({ page }) => {
  await fakeBrowser(page, "granted");
  await openPage(page, "/", "This week");
  await expectGone(homeLine(page));
  await offer(page); await actAs(page, "staff");
  await openAccountItem(page, "Settings");
  await expectGone(page.locator("#alerts"));
});

test("an alert opens its approval first with the focus on it, and says so when it no longer waits", async ({ page }) => {
  await openPage(page, "/approvals", "Approvals");
  const cards = tid(page, "approval-card"), id = (await cards.last().getAttribute("data-approval"))!;
  const open = (approval: string) => page.evaluate((a) => window.history.pushState(null, "", `/approvals?approval=${a}`), approval);
  await open(id);
  await expect(cards.first()).toHaveAttribute("data-approval", id);
  await expect(cards.first()).toBeFocused();
  await expectGone(tid(page, "approval-linked-note"));
  await clickBtn(cards.first(), /^Reject/);
  await expect(tid(page, "approval-linked-note")).toHaveText("The approval you opened no longer waits: it was rejected.");
  await open("a1b2c3d4-1a3f-4b5c-9d7e-000000000009");
  await expect(tid(page, "approval-linked-note")).toContainText("The approval you opened is not here.");
  await expectIdle(page); expect(await seriousAxe(page)).toEqual([]);
});
