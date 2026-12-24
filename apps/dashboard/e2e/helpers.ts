import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";

export const SHOTS = "e2e/__screenshots__";
export const OFFLINE_MSG = "You look offline. Check your connection and try again.";
type Scope = Page | Locator;
type Text = string | RegExp;

export const expectIdle = (s: Scope) => expect(s.locator('[aria-busy="true"]')).toHaveCount(0);
export const expectFetched = (p: Page) => expect(p.locator("[data-fetching]")).toHaveCount(0);
export const h1 = (p: Page, name: Text) => p.getByRole("heading", { level: 1, name });
export const btn = (s: Scope, name: Text, exact = false) => s.getByRole("button", { name, exact });
export const lnk = (s: Scope, name: Text, exact = false) => s.getByRole("link", { name, exact });
export const sw = (s: Scope, name: Text) => s.getByRole("switch", { name });
export const dlg = (p: Page, name: Text) => p.getByRole("dialog", { name });
export const region = (s: Scope, name: Text) => s.getByRole("region", { name });
export const tid = (s: Scope, id: string) => s.getByTestId(id);
export const statusText = (s: Scope, text: Text) => s.getByRole("status").getByText(text);
export const clickBtn = (s: Scope, name: Text, exact = false) => btn(s, name, exact).click();
export const clickLnk = (s: Scope, name: Text, exact = false) => lnk(s, name, exact).click();
export const dealCard = (p: Page, title: string) => p.locator("[data-deal-id]").filter({ hasText: title });
export const mainNav = (p: Page) => p.getByRole("navigation", { name: "Main" }).filter({ visible: true });
export const openAccountMenu = (p: Page) => btn(p, "Account menu").filter({ visible: true }).click();
export const writes = (p: Page, op?: string) => p.evaluate((o) => window.__zsDemo!.writeLog().filter((w) => !o || w.operation === o), op);
export const actAs = (p: Page, role: "owner" | "staff") => p.evaluate((r) => window.__zsDemo!.actAs(r), role);
export const expectNoSample = (s: Scope) => expect(tid(s, "sample-badge")).toHaveCount(0);
export const expectStatus = (s: Scope, text: Text) => expect(statusText(s, text)).toBeVisible();
export const expectAlert = (s: Scope, text: Text, contain = false) =>
  contain ? expect(s.getByRole("alert")).toContainText(text) : expect(s.getByRole("alert")).toHaveText(text);
/** Another tab signs in to another company, and this one is pressed before a request can tell it so. */
export const pressAfterOtherSignIn = (button: Locator) =>
  button.evaluate((el: HTMLElement) => { window.__zsDemo!.signInElsewhere(); el.click(); });
/** This tab was opened for someone who is not signed in any more: it shows and holds nothing. */
export const expectStoppedTab = async (p: Page) => {
  await expect(h1(p, "This tab has stopped")).toBeVisible();
  await expect(tid(p, "switched")).toContainText("If you had just saved something here, sign in as before and check that it went through.");
  await expectGone(tid(p, "toast"), btn(p, "Account menu")); // No message about the first company, and no way to end the other's session.
};
export const expectVisible = async (...ls: Locator[]) => { for (const l of ls) await expect(l).toBeVisible(); };
export const expectHidden = async (...ls: Locator[]) => { for (const l of ls) await expect(l).toBeHidden(); };
export const expectGone = async (...ls: Locator[]) => { for (const l of ls) await expect(l).toHaveCount(0); };
export const expectEnabled = async (...ls: Locator[]) => { for (const l of ls) await expect(l).toBeEnabled(); };
export const expectTexts = async (s: Locator, texts: Text[]) => { for (const t of texts) await expect(s).toContainText(t); };
export const expectTids = async (s: Scope, pairs: Record<string, Text>, contain = false) => {
  for (const [id, text] of Object.entries(pairs)) {
    await (contain ? expect(tid(s, id)).toContainText(text) : expect(tid(s, id)).toHaveText(text));
  }
};
export const fillLabels = async (s: Scope, fields: Record<string, string>) => {
  for (const [label, value] of Object.entries(fields)) await s.getByLabel(label).fill(value);
};
export const fillAndClick = async (s: Scope, fields: Record<string, string>, button: Text, exact = false) => {
  await fillLabels(s, fields); await clickBtn(s, button, exact);
};
export const clickAndStatus = async (p: Page, s: Scope, button: Text, status: Text, exact = false) => {
  await clickBtn(s, button, exact); await expectStatus(p, status);
};
export const submitDlg = async (p: Page, dialog: Locator, button: Text, status?: Text, exact = false) => {
  await clickBtn(dialog, button, exact); await expect(dialog).toBeHidden(); if (status) await expectStatus(p, status);
};
export const expectValues = async (s: Scope, fields: Record<string, string>) => {
  for (const [label, value] of Object.entries(fields)) await expect(s.getByLabel(label)).toHaveValue(value);
};
export const expectDisabled = async (s: Scope, names: Text[], desc?: Text) => {
  for (const n of names) {
    const b = btn(s, n); await expect(b).toBeDisabled(); if (desc) await expect(b).toHaveAccessibleDescription(desc);
  }
};
export const expectInvalid = async (l: Locator, desc?: Text, focused = false) => {
  await expect(l).toHaveAttribute("aria-invalid", "true");
  if (focused) await expect(l).toBeFocused();
  if (desc) await expect(l).toHaveAccessibleDescription(desc);
};
export const expectWriteOutcomes = async (p: Page, op: string, outcomes: string[], sameKey?: boolean) => {
  const rows = await writes(p, op);
  expect(rows.map((w) => w.outcome)).toEqual(outcomes);
  if (sameKey === true) { expect(rows[0]!.idempotencyKey).toBeTruthy(); expect(rows[1]!.idempotencyKey).toBe(rows[0]!.idempotencyKey); }
  if (sameKey === false) expect(rows[1]!.idempotencyKey).not.toBe(rows[0]!.idempotencyKey);
  return rows;
};
export const expectNoOverflow = async (p: Page) =>
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
export async function seriousAxe(p: Page, include?: string, withNodes = false): Promise<string[]> {
  const b = include ? new AxeBuilder({ page: p }).include(include) : new AxeBuilder({ page: p });
  return (await b.analyze()).violations.filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => (withNodes ? `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}` : v.id));
}
export async function shot(p: Page, name: string, project: string, prefix = "") {
  await expectIdle(p);
  const [sw, iw] = await p.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  const w = p.viewportSize()!.width;
  expect(sw, `${name} overflows horizontally`).toBeLessThanOrEqual(w + 1);
  expect(iw).toBe(w);
  await p.screenshot({
    path: `${SHOTS}/${prefix}${project}-${name}.png`, fullPage: true, style: "aside, nav.fixed { position: absolute !important; }",
  });
}
export const viewportShot = (p: Page, name: string, project: string, prefix = "") =>
  p.screenshot({ path: `${SHOTS}/${prefix}${project}-${name}.png` });
export async function expectDialogInset(p: Page) {
  const m = await p.getByRole("dialog").filter({ visible: true }).evaluate((el) => {
    const body = el.querySelector<HTMLElement>('[data-slot="dialog-body"]')!;
    const left = el.getBoundingClientRect().left;
    const minLeft = Math.min(...[...body.children].map((c) => c.getBoundingClientRect().left - left));
    return { scrollLeft: body.scrollLeft, overflow: body.scrollWidth - body.clientWidth, minLeft };
  });
  expect([m.scrollLeft, m.overflow <= 1, m.minLeft >= 15]).toEqual([0, true, true]);
}
export const navTo = async (p: Page, link: string, heading = link) => {
  await clickLnk(mainNav(p), link); await expect(h1(p, heading)).toBeVisible();
};
export const openPage = async (p: Page, path: string, heading: string) => {
  await p.goto(path); await expect(h1(p, heading)).toBeVisible(); await expectIdle(p);
};
export const openAccountItem = async (p: Page, item: "Settings" | "Connections" | "Plan" | "Setup" | "Activity" | "Export your data") => {
  await openAccountMenu(p); await p.getByRole("menuitem", { name: item }).click(); await expect(h1(p, item)).toBeVisible();
};
export async function openCalendar(p: Page, opts: { calendar?: string; view?: "Day" | "Week"; clock?: Date } = {}) {
  if (opts.clock) await p.clock.setFixedTime(opts.clock);
  await p.goto("/calendar");
  await expect(h1(p, "Calendar")).toBeVisible();
  if (opts.calendar) await clickBtn(p.getByRole("group", { name: "Calendar" }), opts.calendar);
  if (opts.view) {
    const vb = btn(p.getByRole("group", { name: "View" }), opts.view);
    await vb.click(); await expect(vb).toHaveAttribute("aria-pressed", "true");
  }
}
export async function openBookingOnFirstOpenDay(p: Page): Promise<{ dialog: Locator; slots: Locator }> {
  await clickBtn(p, "Book appointment");
  const dialog = dlg(p, "Book an appointment");
  await expect(dialog).toBeVisible();
  const [days, slots] = [dialog.getByRole("group").first().getByRole("button"), tid(dialog, "slot-list").getByRole("button")];
  for (let i = 0; i < 7; i += 1) { await days.nth(i).click(); await expectIdle(dialog); if ((await slots.count()) > 0) break; }
  await expect(slots.first()).toBeVisible();
  return { dialog, slots };
}
export async function bookFirstSlot(p: Page) {
  const { dialog, slots } = await openBookingOnFirstOpenDay(p);
  const label = (await slots.first().textContent()) ?? "";
  await slots.first().click();
  await submitDlg(p, dialog, `Book ${label}`, /^Booked /);
}
export async function expectBookingConflict(
  p: Page, takeSlot: (resourceId: string, startsAt: string) => Promise<unknown>, shotName: string, project: string, prefix = "",
) {
  const { dialog, slots } = await openBookingOnFirstOpenDay(p);
  const target = slots.first();
  const [startsAt, resourceId, label] = [
    (await target.getAttribute("data-starts-at"))!, (await dialog.getAttribute("data-resource-id"))!, (await target.textContent()) ?? "",
  ];
  await target.click();
  await takeSlot(resourceId, startsAt);
  await clickBtn(dialog, `Book ${label}`);
  await expectAlert(dialog, "That time was just taken. Pick another slot.");
  await expectGone(dialog.locator(`[data-starts-at="${startsAt}"]`));
  await expect(btn(dialog, "Pick a time")).toBeDisabled();
  await expectDialogInset(p);
  await viewportShot(p, shotName, project, prefix);
}
export async function expectAddAndDuplicateCustomer(p: Page, opts: {
  name: string; email: string; phone: string; search: string; dupName: string; dupEmail: string; existingName: string;
  existingText: Text; project: string; prefix?: string; checkInset?: boolean;
}) {
  await p.goto("/customers");
  const dialog = await openAddCustomer(p, opts.name, opts.email, opts.phone);
  if (opts.checkInset) await expectDialogInset(p);
  await clickBtn(dialog, "Save customer");
  await expect(p).toHaveURL(/\/customers\/[0-9a-f-]{36}$/);
  await expect(h1(p, opts.name)).toBeVisible();
  await lnk(p, "Customers").first().click();
  await p.getByLabel("Search customers").fill(opts.search);
  await expect(lnk(p, new RegExp(opts.name))).toBeVisible();
  await openAddCustomer(p, opts.dupName, opts.dupEmail);
  await clickBtn(dialog, "Save customer");
  await expect(p).toHaveURL(/existing=1/);
  await expectVisible(p.getByText(opts.existingText), h1(p, opts.existingName));
  await shot(p, "14-duplicate-contact", opts.project, opts.prefix);
}
export async function expectDealMoveConflict(p: Page, opts: {
  title: string; from: string; to: string; phone: boolean; conflict: (card: Locator) => Promise<unknown>;
  project: string; prefix?: string; checkValue?: boolean;
}) {
  if (opts.phone) await clickBtn(p, new RegExp(`^${opts.from}`));
  const target = dealCard(p, opts.title);
  await expect(target).toBeVisible();
  await expectFetched(p);
  await opts.conflict(target);
  await target.getByRole("combobox").selectOption({ label: opts.to });
  await expectAlert(region(p, "Pipeline"), `Someone changed ${opts.title}. Reloaded.`);
  if (opts.checkValue) await expect(target.getByRole("combobox")).toHaveValue(/.+/);
  await expect(target.locator("option:checked")).toHaveText(opts.from);
  await viewportShot(p, "15-deal-conflict", opts.project, opts.prefix);
  await expectFetched(p);
  await target.getByRole("combobox").selectOption({ label: opts.to });
  await expectStatus(p, `Moved to ${opts.to}.`);
}
export async function pickCustomer(dialog: Locator, name: string) {
  await dialog.getByLabel(/^Who is it for\?|^Choose another customer/).fill(name.split(" ")[0]!);
  await clickBtn(dialog.getByRole("list", { name: "Matching customers" }), new RegExp(name));
}
export async function openAddCustomer(p: Page, name: string, email: string, phone?: string): Promise<Locator> {
  await clickBtn(p, "Add customer");
  const dialog = dlg(p, "Add a customer");
  await fillLabels(dialog, phone ? { Name: name, Email: email, Phone: phone } : { Name: name, Email: email });
  return dialog;
}
export async function openPipeline(p: Page, phone: boolean, stage?: string) {
  await p.goto("/customers?view=pipeline");
  if (phone && stage) await clickBtn(p, new RegExp(`^${stage}`));
  await expectFetched(p);
}
export async function publishTagline(p: Page, tagline: string) {
  await clickBtn(p, "Edit site");
  const editor = dlg(p, "Edit site");
  await fillAndClick(editor, { Tagline: tagline }, "Publish");
  await expect(editor).toBeHidden();
}
export async function expectUnobscured(target: Locator, label = "element") {
  await expect(target).toBeInViewport();
  const hit = await target.evaluate((el) => {
    const b = el.getBoundingClientRect();
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { ok: top !== null && (top === el || el.contains(top)), covering: top?.outerHTML.slice(0, 120) ?? null };
  });
  expect(hit.ok, `${label} is covered by ${hit.covering}`).toBe(true);
}
export async function findWebsiteBooking(p: Page, name: Text, maxDays = 14): Promise<Locator> {
  const [cals, head] = [p.getByRole("group", { name: "Calendar" }).getByRole("button"), p.locator('h2[aria-live="polite"]')];
  const step = async (dir: "Next day" | "Previous day") => {
    const before = await head.textContent(); await clickBtn(p, dir); await expect(head).not.toHaveText(before ?? ""); await expectIdle(p);
  };
  await clickBtn(p, "Day", true);
  const count = await cals.count();
  for (let i = 0; i < Math.max(count, 1); i += 1) {
    if (count > 0) { await cals.nth(i).click(); await expect(cals.nth(i)).toHaveAttribute("aria-pressed", "true"); }
    await expectIdle(p);
    for (let d = 0; d < maxDays; d += 1) {
      const row = p.locator('li[data-source="website"]').filter({ hasText: name });
      if ((await row.count()) > 0) return row.first();
      if (d < maxDays - 1) await step("Next day");
    }
    for (let d = 0; d < maxDays - 1; d += 1) await step("Previous day");
  }
  throw new Error(`No website booking for ${String(name)} in the next ${maxDays} days`);
}
