// The briefing on Home, on the demo adapter, at 390x844 and 1440x900 (inbox-home.md H-9..H-13; ZSB-35).
import { expect, test, type Page } from "@playwright/test";
import {
  actAs, btn, clickBtn, expectFetched, expectGone, expectIdle, expectVisible, expectWriteOutcomes, mainNav, navTo, openAddCustomer,
  openPage, region, tid, viewportShot, writes,
} from "./helpers";

const tray = (page: Page) => region(page, "Your briefing");
const LINKS = { approvals: "/approvals", threads: "/inbox", bookings_today: "/calendar", new_leads: "/customers", reply_drafts: "/agents" };
interface Voice { spoken: string[]; finish(): void }
const spoken = (page: Page) => page.evaluate(() => (window as unknown as { __voice: Voice }).__voice.spoken);
const finish = (page: Page) => page.evaluate(() => (window as unknown as { __voice: Voice }).__voice.finish());
/** A browser voice that keeps what it was told to say and ends when the test says so. Like a real one, it reports a stop a moment later. */
const fakeVoice = (page: Page) => page.addInitScript(() => {
  const spoken: string[] = [];
  let queue: SpeechSynthesisUtterance[] = [];
  const event = (name: string) => new Event(name) as SpeechSynthesisErrorEvent;
  Object.defineProperty(window, "speechSynthesis", { value: {
    get speaking() { return queue.length > 0; }, pending: false,
    speak: (u: SpeechSynthesisUtterance) => { queue.push(u); spoken.push(u.text); },
    cancel: () => { const cut = queue; queue = []; spoken.push("(stopped)"); setTimeout(() => cut.forEach((u) => u.onerror?.(event("error"))), 150); },
  } });
  Object.assign(window, { __voice: { spoken, finish: () => { const done = queue; queue = []; done.forEach((u) => u.onend?.(event("end"))); } } });
});
const opens = async (page: Page) => (await writes(page, "home.briefing.open")).length;

test("Home opens with the briefing above the fold, and every line leads to its screen", async ({ page }, info) => {
  await openPage(page, "/", "This week");
  await expectIdle(page);
  // The fold is the top of the phone's dock, which floats over the page.
  const fold = info.project.name === "phone" ? (await mainNav(page).boundingBox())!.y : page.viewportSize()!.height;
  const bottom = async () => { const box = (await tray(page).boundingBox())!; return box.y + box.height; };
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await bottom()).toBeLessThanOrEqual(fold);
  await viewportShot(page, "24-home-briefing", info.project.name);

  const lines = tray(page).getByRole("listitem");
  const kinds = await lines.evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")!.replace("briefing-", "")));
  expect(kinds).toEqual(expect.arrayContaining(["approvals", "threads"]));
  await expect(tid(page, "briefing-approvals")).toHaveText(/^\d+ approvals? waits? for you\.$/);
  for (const kind of kinds as (keyof typeof LINKS)[]) {
    const link = tid(page, `briefing-${kind}`).getByRole("link");
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${LINKS[kind]}$`));
    await navTo(page, "Home", "This week");
  }
  // Seen once, so the next one starts here: coming back tells the same briefing and records nothing more.
  await expectWriteOutcomes(page, "home.briefing.open", ["applied"]);
  await expect(tray(page)).toContainText(/New leads and agent work since [A-Z][a-z]{2}, [A-Z][a-z]{2} \d+, \d+:\d{2} [AP]M\./);

  await navTo(page, "Customers");
  await clickBtn(await openAddCustomer(page, "Lior Benzaquen", "lior@example.com"), "Save customer");
  await expect(page).toHaveURL(/\/customers\/[0-9a-f-]{36}$/);
  await navTo(page, "Home", "This week");
  await expect(tid(page, "briefing-new_leads")).toHaveText("1 new lead.");
  await expect(tid(page, "briefing-new_leads").getByRole("link")).toHaveAttribute("href", "/customers");

  // The demo has no more to tell, so fill the card with every line there is, at the length of the longest.
  await lines.last().evaluate((last) => {
    const list = last.parentElement!;
    while (list.children.length < 7) list.append(last.cloneNode(true));
    for (const li of [...list.children].slice(4)) li.querySelector("span")!.textContent = "Your Front desk queued 24 appointment reminders.";
  });
  await expect(lines).toHaveCount(7);
  expect(await bottom()).toBeLessThanOrEqual(fold);
});

test("reads the briefing aloud with the browser's voice, and stops when asked or when the page is left", async ({ page }) => {
  await fakeVoice(page);
  await openPage(page, "/", "This week");
  await expectIdle(page);
  const lines = await tray(page).getByRole("listitem").allTextContents();
  await clickBtn(tray(page), "Read aloud");
  await expectVisible(btn(tray(page), "Stop reading"));
  expect(await spoken(page)).toEqual(lines); // One sentence at a time.
  await finish(page);
  await clickBtn(tray(page), "Read aloud");
  await clickBtn(tray(page), "Stop reading");
  await clickBtn(tray(page), "Read aloud");
  await page.waitForTimeout(400); // The first reading's late stop event must not end the second one.
  await expectVisible(btn(tray(page), "Stop reading"));
  expect(await spoken(page)).toEqual([...lines, ...lines, "(stopped)", ...lines]);
  await navTo(page, "Calendar");
  expect((await spoken(page)).at(-1)).toBe("(stopped)");
  await navTo(page, "Home", "This week");
  await clickBtn(tray(page), "Read aloud");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expectVisible(btn(tray(page), "Read aloud"));
});

test("a screen that nobody looks at opens no briefing, and coming back to the window reads it again", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __hidden: true });
    Object.defineProperty(Document.prototype, "visibilityState", { configurable: true,
      get: () => ((window as unknown as { __hidden: boolean }).__hidden ? "hidden" : "visible") });
  });
  await openPage(page, "/", "This week");
  await expectVisible(tid(page, "briefing-threads"));
  expect(await opens(page)).toBe(0);
  await page.evaluate(() => { Object.assign(window, { __hidden: false }); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
  await expect.poll(() => opens(page)).toBe(1);
  // A window beside another one stays visible: only `focus` says that the person is back.
  await page.evaluate(() => { window.__zsDemo!.setOffline(true); window.dispatchEvent(new Event("focus")); });
  await expect(tray(page).getByRole("alert")).toBeVisible({ timeout: 10_000 });
  await expectGone(tid(page, "briefing-threads"));
  await page.evaluate(() => window.__zsDemo!.setOffline(false));
  await clickBtn(tray(page), "Try again");
  await expectVisible(tid(page, "briefing-threads"));
  expect(await opens(page)).toBe(1);
});

test("a late answer to the open action does not bring old figures back over a failed read", async ({ page }) => {
  await openPage(page, "/inbox", "Inbox");
  await page.evaluate(() => window.__zsDemo!.delayNextWrite(8_000));
  await navTo(page, "Home", "This week");
  await expectVisible(tid(page, "briefing-threads"));
  await page.waitForTimeout(1_000); // The open action has left and waits for its answer.
  await page.evaluate(() => { window.__zsDemo!.setOffline(true); window.dispatchEvent(new Event("focus")); });
  await expect(tray(page).getByRole("alert")).toBeVisible({ timeout: 5_500 });
  expect(await opens(page)).toBe(0);
  await expect.poll(() => opens(page), { timeout: 10_000 }).toBe(1);
  await expectVisible(tray(page).getByRole("alert"));
  await expectGone(tid(page, "briefing-threads"));
});

test("a browser without a voice shows no button, and staff hear nothing of approvals", async ({ page }) => {
  await page.addInitScript(() => { Reflect.deleteProperty(Window.prototype, "speechSynthesis"); Reflect.deleteProperty(window, "speechSynthesis"); });
  await openPage(page, "/inbox", "Inbox");
  await actAs(page, "staff");
  await navTo(page, "Home", "This week");
  await expectFetched(page); await expectIdle(page);
  await expectVisible(tid(page, "briefing-threads"));
  await expectGone(tid(page, "briefing-approvals"), btn(tray(page), "Read aloud"));
});

test("a briefing is still shown when the record that it was opened gets no answer", async ({ page }) => {
  await openPage(page, "/inbox", "Inbox");
  await page.evaluate(() => window.__zsDemo!.loseNextResponse());
  await navTo(page, "Home", "This week");
  await expectVisible(tid(page, "briefing-threads"));
  await expect.poll(() => opens(page)).toBe(1);
  await expectVisible(tid(page, "briefing-threads"));
  await expectGone(tray(page).getByRole("alert"));
});
