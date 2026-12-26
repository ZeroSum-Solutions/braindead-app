import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import {
  actAs, clickBtn, dealCard, expectFetched, expectGone, expectIdle, fillLabels, h1, mainNav, openAccountItem, openPage, seriousAxe, sw,
  tid,
} from "./helpers";

const PAGES = [
  ["/", "This week"], ["/approvals", "Approvals"], ["/inbox", "Inbox"], ["/calendar", "Calendar"], ["/customers", "Customers"],
  ["/customers?view=pipeline", "Customers"], ["/customers/enrichment", "Company details to review"],
  ["/site", "Site"], ["/agents", "Agents"], ["/account/settings", "Settings"], ["/account/connections", "Connections"],
  ["/account/activity", "Activity"], ["/account/activity/5d3f9b21-7c4e-4a6b-8f82-1e3d5c7b9f01", "Receipt"],
  ["/account/plan", "Plan"], ["/account/export", "Export your data"], ["/setup", "Setup"], ["/sign-up", "Sign up"],
] as const;
const THEMES = ["dark", "light"] as const;

const pickTheme = (page: Page, theme: (typeof THEMES)[number]) =>
  page.addInitScript((v) => localStorage.setItem("zs-theme", v), theme);

async function open(page: Page, path: string, heading: string) {
  await openPage(page, path, heading);
  await page.addStyleTag({
    content: "html { --surface-lit: color-mix(in srgb, var(--surface), white 3.5%) !important; } "
      + "html[data-theme=light] { --surface-lit: #fbfbfc !important; }",
  });
}

const domAudit = (page: Page) => page.evaluate(() => {
  const smallTargets = [...document.querySelectorAll<HTMLElement>(
    "a[href], button, select, input:not([type=hidden]), textarea, [role=switch], [role=menuitem]",
  )].flatMap((el) => {
    const b = el.getBoundingClientRect();
    if (b.width <= 1 || b.height <= 1 || getComputedStyle(el).visibility === "hidden" || (b.width >= 43 && b.height >= 43)) return [];
    const label = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40);
    return [`${el.tagName.toLowerCase()} "${label}" ${Math.round(b.width)}x${Math.round(b.height)}`];
  });
  const brokenLabels = [...document.querySelectorAll("label[for]")].flatMap((label) => {
    const t = document.getElementById(label.getAttribute("for")!);
    const ok = t !== null && ["INPUT", "SELECT", "TEXTAREA", "BUTTON", "METER", "OUTPUT", "PROGRESS"].includes(t.tagName);
    return ok ? [] : [`label "${label.textContent?.trim()}" -> ${t?.tagName ?? "nothing"}`];
  });
  const silentDisabled = [...document.querySelectorAll<HTMLButtonElement>("button:disabled, [role=switch][disabled]")].flatMap((b) => {
    if (b.getBoundingClientRect().width <= 1 || b.getAttribute("aria-busy") === "true" || /^Pick /.test(b.textContent ?? "")) return [];
    const reasons = (b.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id))
      .filter((n): n is HTMLElement => n !== null && n.getBoundingClientRect().height > 0 && (n.textContent ?? "").trim() !== "");
    return reasons.length > 0 ? [] : [`"${(b.getAttribute("aria-label") ?? b.textContent ?? "").trim()}"`];
  });
  return { smallTargets, brokenLabels, silentDisabled };
});

async function clippedFocusRings(page: Page, maxTabs = 45) {
  const problems = new Set<string>();
  await page.locator("body").focus();
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press("Tab");
    const issue = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const s = getComputedStyle(el);
      const name = `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}"`;
      if (s.outlineStyle === "none" || parseFloat(s.outlineWidth) < 2) return `${name} has no visible focus outline`;
      const [r, b] = [parseFloat(s.outlineOffset) + parseFloat(s.outlineWidth), el.getBoundingClientRect()];
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const [c, a] = [getComputedStyle(n), n.getBoundingClientRect()];
        const [il, it] = [a.left + n.clientLeft, a.top + n.clientTop];
        const cutX = c.overflowX !== "visible" && (b.left - r < il - 1 || b.right + r > il + n.clientWidth + 1);
        const cutY = c.overflowY !== "visible" && (b.top - r < it - 1 || b.bottom + r > it + n.clientHeight + 1);
        if (cutX || cutY) return `${name} ring clipped by ${n.tagName.toLowerCase()}.${[...n.classList].slice(0, 3).join(".")}`;
      }
      return null;
    });
    if (issue) problems.add(issue);
  }
  return [...problems];
}

async function checkClean(page: Page, label = "") {
  const p = label ? `${label}: ` : "";
  await expectIdle(page);
  const { smallTargets, brokenLabels, silentDisabled } = await domAudit(page);
  expect(await seriousAxe(page, undefined, true), `${p}serious or critical axe violations`).toEqual([]);
  expect(smallTargets, `${p}targets under 44px`).toEqual([]);
  expect(brokenLabels, `${p}labels without a control`).toEqual([]);
  expect(silentDisabled, `${p}disabled buttons without a visible reason`).toEqual([]);
  expect(await clippedFocusRings(page), `${p}focus rings`).toEqual([]);
}

async function checkContrast(page: Page, label: string) {
  const axe = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
  expect(axe.violations.flatMap((v) => v.nodes.slice(0, 5).map((n) => n.target.join(" "))), label).toEqual([]);
}

test.describe("accessibility", () => {
  for (const [path, heading] of PAGES) {
    test(`${path} has no serious axe issues, small targets, broken labels, silent disabled buttons or clipped focus`, async ({ page }) => {
      await pickTheme(page, "light");
      await open(page, path, heading);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await checkClean(page);
    });
  }

  test("/setup's preview and applied views have no serious axe issues, small targets, broken labels, silent disabled buttons or clipped"
    + " focus", async ({ page }) => {
    await pickTheme(page, "light");
    await open(page, "/setup", "Setup");
    await clickBtn(tid(page, "template-fitness"), "See the full preview");
    await expect(h1(page, "Gym or personal trainer")).toBeVisible();
    await checkClean(page, "preview");
    await clickBtn(page, "All templates");
    await clickBtn(tid(page, "template-general"), "Enter your details");
    await sw(page, "Open on Monday").click();
    await clickBtn(page, "Check the result");
    await expect(page.getByText("Some details need another look.")).toBeVisible();
    await checkClean(page, "details");
    await fillLabels(page, { "What it does": "We tune pianos.", Services: "Tuning", "Monday opens": "09:00", "Monday closes": "17:00" });
    await clickBtn(page, "Check the result");
    await expect(h1(page, "Check and confirm")).toBeVisible();
    await checkClean(page, "details, confirm");
    await clickBtn(page, "Change the details");
    await clickBtn(page, "All templates");
    await clickBtn(tid(page, "template-fitness"), "See the full preview");
    await clickBtn(page, "Set up with this template");
    await expect(h1(page, "This week")).toBeVisible();
    await openAccountItem(page, "Setup");
    await expect(tid(page, "applied-page")).toBeVisible();
    await checkClean(page, "applied");
    await actAs(page, "staff");
    await expect(sw(page, "Take the booking page live")).toBeDisabled();
    await checkClean(page, "applied, staff");
  });

  for (const theme of THEMES) {
    for (const [path, heading] of PAGES) {
      test(`${path} meets text contrast in the ${theme} theme`, async ({ page }) => {
        await pickTheme(page, theme);
        await open(page, path, heading);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await checkContrast(page, `${theme}-theme contrast`);
      });
    }
    test(`an open conversation meets text contrast in the ${theme} theme`, async ({ page }) => {
      await pickTheme(page, theme);
      await open(page, "/inbox", "Inbox");
      await page.getByRole("main").getByRole("listitem").getByRole("link").first().click();
      await expect(page).toHaveURL(/\/inbox\/.+/);
      await expectIdle(page);
      await checkContrast(page, `${theme}-theme thread contrast`);
    });
    test(`the lit nav item stands out from the bar in the ${theme} theme`, async ({ page }) => {
      await pickTheme(page, theme);
      await open(page, "/", "This week");
      const ratio = await mainNav(page).evaluate((nav) => {
        const lum = (v: string) => {
          const ch = (v.match(/[\d.]+/g) ?? []).slice(0, 3).map((x) => {
            const c = Number(x) / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * (ch[0] ?? 0) + 0.7152 * (ch[1] ?? 0) + 0.0722 * (ch[2] ?? 0);
        };
        const lit = nav.querySelector('[aria-current="page"]')?.parentElement?.querySelector("span[aria-hidden]");
        if (!lit) return 0;
        const [a, b] = [lum(getComputedStyle(lit).backgroundColor), lum(getComputedStyle(nav).backgroundColor)];
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      expect(ratio, "lit item against the nav bar").toBeGreaterThanOrEqual(3);
    });
  }

  test("the site editor's labels all point at controls, and its disabled buttons say why", async ({ page }) => {
    await open(page, "/site", "Site");
    await clickBtn(page, "Edit site");
    await expect(page.getByRole("dialog")).toBeVisible();
    const { brokenLabels, silentDisabled } = await domAudit(page);
    expect([brokenLabels, silentDisabled, await seriousAxe(page, '[role="dialog"]')]).toEqual([[], [], []]);
  });

  test("an open conversation keeps one visible h1 and takes focus", async ({ page }) => {
    await open(page, "/inbox", "Inbox");
    const first = page.getByRole("main").getByRole("listitem").getByRole("link").first();
    const name = (await first.locator("span.truncate").first().textContent())!.trim();
    await first.click();
    await expect(page).toHaveURL(/\/inbox\/.+/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(h1(page, "Inbox")).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name })).toBeFocused();
  });

  test("toasts can be dismissed from the keyboard and stay at least ten seconds", async ({ page }, info) => {
    await page.clock.install();
    await page.goto("/customers?view=pipeline");
    if (info.project.name === "phone") await clickBtn(page, /^Design/);
    await expectFetched(page);
    await page.evaluate(() => {
      const log: { added?: number; removed?: number } = {};
      (window as unknown as { __toastLog: typeof log }).__toastLog = log;
      new MutationObserver((records) => {
        for (const r of records) {
          if (r.addedNodes.length > 0) log.added ??= Date.now();
          if (r.removedNodes.length > 0) log.removed ??= Date.now();
        }
      }).observe(document.querySelector("[role=status][aria-live]")!, { childList: true });
    });
    const ring = dealCard(page, "Custom engagement ring, 2 ct oval");
    await ring.getByRole("combobox").selectOption({ label: "Deposit" });
    const toast = tid(page, "toast").filter({ hasText: "Moved to Deposit." });
    await expect(toast).toBeVisible();
    await page.clock.runFor(11_000);
    await expectGone(toast);
    expect(await page.evaluate(() => {
      const log = (window as unknown as { __toastLog: { added: number; removed: number } }).__toastLog;
      return log.removed - log.added;
    }), "ms the toast stayed").toBeGreaterThanOrEqual(10_000);
    if (info.project.name === "phone") await clickBtn(page, /^Deposit/);
    await ring.getByRole("combobox").selectOption({ label: "Design" });
    const next = tid(page, "toast").filter({ hasText: "Moved to Design." });
    await expect(next).toBeVisible();
    const dismiss = next.getByRole("button", { name: "Dismiss" });
    await dismiss.focus();
    await expect(dismiss).toBeFocused();
    await page.keyboard.press("Enter");
    await expectGone(next);
  });
});
