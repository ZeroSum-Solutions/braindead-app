import { expect, test, type Frame, type Page } from "@playwright/test";
import { BOOKER_ORIGIN, jsonResp, makeBookerKey, serveBookerStatic, slotsAfter } from "./booker-helper";

// public-intake.md P-16: host --zs-booking-* theming under real CSP, auto-resize, contrast, focus.
const SITE = "https://site.test";
const KEY = makeBookerKey("Th3m_");
const RESOURCE_ID = "2b7c9d1e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const NOW = new Date("2026-11-10T12:00:00.000Z");
const DEFAULT_FONT = `system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
const HOST = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:0;padding:16px;background:#000}.dark{--zs-booking-bg:#111113;--zs-booking-surface:#000;--zs-booking-text:#fff;
--zs-booking-muted:#8a8a93;--zs-booking-accent:#5b4cff;--zs-booking-accent-text:#fff;--zs-booking-border:#2a2a30;
--zs-booking-link:#a99fff;--zs-booking-error:#ff6b5e;--zs-booking-radius:12px;--zs-booking-font:Geist,-apple-system,"Segoe UI",sans-serif}
</style></head><body><div id="plain" data-zs-booking="${KEY}"></div>
<div id="dark" class="dark" data-zs-booking="${KEY}" data-zs-header="hidden"></div>
<script src="${BOOKER_ORIGIN}/embed.js" async></script></body></html>`;

async function serve(page: Page) {
  await page.route(`${SITE}/**`, (r) => r.fulfill({ contentType: "text/html; charset=utf-8", body: HOST }));
  await page.route(`${BOOKER_ORIGIN}/**`, (r) => {
    const p = new URL(r.request().url()).pathname;
    const hit = serveBookerStatic(r, KEY, p);
    if (hit) return hit;
    if (p === `/public/v1/pages/${KEY}`) {
      return r.fulfill(jsonResp(200, {
        businessName: "Northside Studio", title: "Book a consult", description: "A short call to plan your first visit.",
        resources: [{ id: RESOURCE_ID, name: "Consult", timeZone: "America/Chicago", slotLengthMinutes: 30 }],
        disclosure: { version: "v1", text: "We may send updates about this booking." },
      }));
    }
    if (p === `/public/v1/pages/${KEY}/slots`) {
      return r.fulfill(jsonResp(200, { resourceId: RESOURCE_ID, slots: slotsAfter(NOW, [15, 16, 17, 18], [1, 2, 3], 1_800_000) }));
    }
    return r.fulfill({ status: 404, body: "" });
  });
}

const frameById = async (p: Page, id: string): Promise<Frame> => {
  const f = await (await p.locator(`#${id} iframe`).elementHandle())!.contentFrame();
  await expect(f!.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  return f!;
};
const frames = async (p: Page) => ({ plain: await frameById(p, "plain"), dark: await frameById(p, "dark") });
const styleOf = (f: Frame, sel: string, prop: string) =>
  f.locator(sel).first().evaluate((el, pr) => getComputedStyle(el).getPropertyValue(pr), prop);
const frameH = (p: Page, id: string) => p.locator(`#${id} iframe`).evaluate((el) => el.getBoundingClientRect().height);
const expectStyles = async (f: Frame, checks: [string, string, string][]) => {
  for (const [sel, prop, exp] of checks) expect(await styleOf(f, sel, prop), `${sel} ${prop}`).toBe(exp);
};
const mountDiv = (p: Page, id: string, attrs: Record<string, string>) =>
  p.evaluate(([i, a]) => {
    const el = document.createElement("div");
    el.id = i;
    for (const [k, v] of Object.entries(a)) el.setAttribute(k, v);
    document.body.append(el);
  }, [id, attrs] as const);

async function expectNoInnerScroll(p: Page, id: string, f: Frame) {
  await expect.poll(async () => (await f.evaluate(() => document.documentElement.scrollHeight)) <= Math.ceil(await frameH(p, id)) + 1)
    .toBe(true);
  expect(await f.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}

const unreadable = (target: Frame | Page) => target.evaluate(() => {
  type C = { r: number; g: number; b: number; a: number };
  const parse = (v: string): C | null => {
    const m = /^rgba?\(([^)]+)\)$/.exec(v) ?? /^color\(srgb ([^)]+)\)$/.exec(v);
    if (!m) return null;
    const p = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    const s = v.startsWith("color") ? 255 : 1;
    return { r: p[0]! * s, g: p[1]! * s, b: p[2]! * s, a: p[3] ?? 1 };
  };
  const over = (t: C, u: C): C =>
    ({ r: t.r * t.a + u.r * (1 - t.a), g: t.g * t.a + u.g * (1 - t.a), b: t.b * t.a + u.b * (1 - t.a), a: 1 });
  const behind = (el: Element | null): C => {
    const layers: C[] = [];
    for (let n = el; n; n = n.parentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    return layers.reverse().reduce((acc, l) => over(l, acc), { r: 255, g: 255, b: 255, a: 1 });
  };
  const lum = ({ r, g, b }: C) => {
    const [lr, lg, lb] = [r, g, b].map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
  };
  const ratio = (a: C, b: C) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };
  const label = (el: Element) => `${el.tagName.toLowerCase()}.${el.className || el.id}:${(el.textContent || el.id).trim().slice(0, 30)}`;
  const texts = [...document.querySelectorAll<HTMLElement>(
    "h1, h2, p, small, label, legend, span, button, input:not([type=checkbox]), textarea, .booker-sub",
  )].filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().width > 1
    && !el.closest(".booker-trap") && !(el as HTMLButtonElement).disabled
    && (el.matches("input, textarea") || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())));
  const problems = texts.length ? [] : [{ what: "nothing", detail: "no visible text found" }];
  for (const el of texts) {
    const color = getComputedStyle(el).color;
    const fg = parse(color);
    if (!fg) { problems.push({ what: label(el), detail: `unparsed ${color}` }); continue; }
    if (fg.a < 1) problems.push({ what: label(el), detail: `alpha ${fg.a}` });
    const bg = behind(el);
    const r = ratio(over(fg, bg), bg);
    if (r < 4.5) problems.push({ what: label(el), detail: `${r.toFixed(2)}:1 ${color} on rgb(${bg.r},${bg.g},${bg.b})` });
  }
  const f = document.activeElement as HTMLElement | null;
  if (f && f !== document.body && f.matches(":focus-visible")) {
    const s = getComputedStyle(f);
    const ring = parse(s.outlineColor);
    if (s.outlineStyle === "none" || !ring) problems.push({ what: `focus ${label(f)}`, detail: "no outline" });
    else if (ratio(ring, behind(f.parentElement)) < 3) problems.push({ what: `focus ${label(f)}`, detail: "ring too faint" });
  }
  return problems;
});

async function walkReadable(page: Page, params: Record<string, string>) {
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}?${new URLSearchParams(params)}`);
  await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  const day = page.locator(".booker-grid button").first();
  await day.focus();
  await day.press("Tab");
  expect(await unreadable(page), "date step").toEqual([]);
  await day.click();
  await expect(page.locator(".booker-link").first()).toBeVisible();
  expect(await unreadable(page), "time step").toEqual([]);
  await page.locator(".booker-grid button").first().click();
  await expect(page.getByRole("heading", { name: "Your details" })).toBeVisible();
  await page.locator("#booker-name").fill("Typed name");
  await page.locator("#booker-name").press("Tab");
  expect(await unreadable(page), "details step").toEqual([]);
  await page.locator("#booker-name").fill("");
  await page.locator(".booker-primary").click();
  await expect(page.locator(".booker-error").first()).toBeVisible();
  expect(await unreadable(page), "details with errors").toEqual([]);
}

test.use({ timezoneId: "America/Chicago" });
test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(NOW); await serve(page); await page.goto(`${SITE}/`); });

test("an embed that sets nothing keeps today's look", async ({ page }) => {
  const { plain } = await frames(page);
  await expectStyles(plain, [
    ["body", "background-color", "rgb(255, 255, 255)"], ["body", "color", "rgb(29, 35, 42)"],
    ["body", "font-family", DEFAULT_FONT], [".booker-choice", "border-color", "rgb(216, 221, 227)"],
    [".booker-choice", "border-radius", "8px"],
  ]);
  expect(await styleOf(plain, "h1", "position")).not.toBe("absolute");
  expect(await plain.evaluate(() => document.documentElement.getAttribute("style"))).toBeNull();
});

test("the host's --zs-booking-* properties theme the frame under its CSP", async ({ page }) => {
  const { dark } = await frames(page);
  await expectStyles(dark, [
    ["body", "background-color", "rgb(17, 17, 19)"], ["body", "color", "rgb(255, 255, 255)"],
    ["body", "font-family", `Geist, -apple-system, "Segoe UI", sans-serif`],
    [".booker-choice", "background-color", "rgb(0, 0, 0)"], [".booker-choice", "border-color", "rgb(42, 42, 48)"],
    [".booker-choice", "border-radius", "12px"], [".booker-choice small", "color", "rgb(138, 138, 147)"],
    [":root", "color-scheme", "dark"], ["h1", "position", "absolute"], [".booker-desc", "position", "absolute"],
  ]);
  await expect(dark.getByRole("heading", { name: "Book a consult" })).toBeAttached();
  await expect(dark.getByText("Northside Studio", { exact: true })).toBeVisible();
  await dark.locator(".booker-grid button").first().click();
  await expect(dark.locator(".booker-link")).toBeVisible();
  expect(await styleOf(dark, ".booker-link", "color")).toBe("rgb(169, 159, 255)");
  await dark.locator(".booker-grid button").first().click();
  await expectStyles(dark, [
    [".booker-primary", "background-color", "rgb(91, 76, 255)"], [".booker-primary", "color", "rgb(255, 255, 255)"],
    ["#booker-name", "background-color", "rgb(0, 0, 0)"], ["#booker-name", "color", "rgb(255, 255, 255)"],
  ]);
});

test("a hostile value in the page URL is dropped", async ({ page }) => {
  const evil: string[] = [];
  page.on("request", (req) => { if (new URL(req.url()).hostname === "evil.test") evil.push(req.url()); });
  const q = new URLSearchParams({
    bg: "red;}body{background:url(https://evil.test/x)}", font: `x";}*{color:red}`, accent: "url(https://evil.test/a)",
  });
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}?${q}`);
  await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(255, 255, 255)");
  expect(await page.evaluate(() => document.documentElement.getAttribute("style"))).toBeNull();
  expect(evil).toEqual([]);
});

test("each step fits its content, with 44 px targets and visible focus", async ({ page }) => {
  const { plain, dark } = await frames(page);
  for (const [id, frame] of [["plain", plain], ["dark", dark]] as const) {
    await expectNoInnerScroll(page, id, frame);
    const dateH = await frameH(page, id);
    const day = frame.locator(".booker-grid button").first();
    await day.focus();
    await day.press("Tab");
    expect(await frame.evaluate(() => {
      const a = document.activeElement as HTMLElement;
      return [a.tagName, getComputedStyle(a).outlineStyle];
    })).toEqual(["BUTTON", "solid"]);
    await day.click();
    await expectNoInnerScroll(page, id, frame);
    await frame.locator(".booker-grid button").first().click();
    await expect(frame.getByRole("heading", { name: "Your details" })).toBeVisible();
    await expectNoInnerScroll(page, id, frame);
    const small = await frame.evaluate(() => [
      ...document.querySelectorAll<HTMLElement>("button, input:not([type=checkbox]), textarea, .booker-check"),
    ].filter((el) => el.offsetParent !== null && !el.closest(".booker-trap"))
      .filter((el) => { const r = el.getBoundingClientRect(); return r.height < 44 || r.width < 44; })
      .map((el) => el.textContent?.trim() || el.id));
    expect(small).toEqual([]);
    await frame.getByRole("button", { name: "Choose another time" }).click();
    await frame.getByRole("button", { name: "Back to days" }).click();
    await expect.poll(() => frameH(page, id)).toBeLessThanOrEqual(dateH + 1);
    await expectNoInnerScroll(page, id, frame);
  }
});

test("an element added after embed.js loaded is mounted too (single-page sites)", async ({ page }) => {
  await frames(page);
  await mountDiv(page, "late", { "data-zs-booking": KEY });
  await expect(page.locator("#late iframe")).toHaveCount(1);
});

test("the readability check itself catches faint, see-through and white-on-white text", async ({ page }) => {
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}`);
  await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  expect(await unreadable(page)).toEqual([]);
  await page.evaluate(() => document.documentElement.style.setProperty("--zs-muted", "#ffffff"));
  expect((await unreadable(page)).some((p) => /^p\.booker-sub/.test(p.what))).toBe(true);
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--zs-muted");
    document.documentElement.style.setProperty("--zs-ink", "rgba(29, 35, 42, 0.5)");
  });
  expect((await unreadable(page)).some((p) => p.detail.startsWith("alpha"))).toBe(true);
});

const TOKENS = ["bg", "surface", "text", "muted", "accent", "accent-text", "border", "link", "error"];
const every = (v: string) => Object.fromEntries(TOKENS.map((k) => [k, v]));
for (const val of ["transparent", "inherit", "currentcolor", "none", "notacolour", "rgb(1)", "rgb(1,2,3,)", "#ffffff00", "#0000"]) {
  test(`colour ${val} on every token is dropped and every text stays readable`, async ({ page }) => {
    const posts: string[] = [];
    page.on("request", (req) => { if (req.method() === "POST") posts.push(req.url()); });
    await walkReadable(page, every(val));
    expect(await page.evaluate(() => document.documentElement.getAttribute("style"))).toBeNull();
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgb(255, 255, 255)");
    expect(posts).toEqual([]);
  });
}
for (const [label, params] of [
  ["all tokens white", every("#ffffff")], ["bg=#000 alone", { bg: "#000" }], ["surface=#000000 alone", { surface: "#000000" }],
  ["muted white on white", { muted: "#ffffff" }],
  ["the documented plain-iframe example", { bg: "#111113", text: "#ffffff", accent: "#5b4cff" }],
] as const) {
  test(`a partial theme keeps every text readable: ${label}`, async ({ page }) => { await walkReadable(page, params); });
}
test("a dark page set alone gets light ink, not the default dark text", async ({ page }) => {
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}?bg=%23000`);
  await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).color)).toBe("rgb(255, 255, 255)");
  expect(await page.locator(".booker-choice").first().evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(0, 0, 0)");
});
for (const font of ["inherit", "caption", "initial"]) {
  test(`font=${font} is dropped`, async ({ page }) => {
    await page.goto(`${BOOKER_ORIGIN}/book/${KEY}?font=${font}`);
    await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
    expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toBe(DEFAULT_FONT);
    expect(await page.evaluate(() => document.documentElement.getAttribute("style"))).toBeNull();
  });
}
test("header=0 is ignored on a page opened on its own", async ({ page }) => {
  await page.goto(`${BOOKER_ORIGIN}/book/${KEY}?embed=1&header=0`);
  await expect(page.getByRole("heading", { name: "Pick a day" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.getAttribute("data-header"))).toBeNull();
  expect(await page.locator("h1").evaluate((el) => getComputedStyle(el).position)).not.toBe("absolute");
  await expect(page.getByRole("heading", { name: "Book a consult" })).toBeVisible();
});
test("the first paint and a slot refresh never move focus; a click-only step change does", async ({ page }) => {
  let slotFetches = 0;
  page.on("request", (req) => { if (req.url().includes("/slots")) slotFetches += 1; });
  const { plain } = await frames(page);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  expect(await plain.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  const third = plain.locator(".booker-grid button").nth(2);
  await third.focus();
  const label = await third.textContent();
  const before = slotFetches;
  await plain.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => slotFetches).toBeGreaterThan(before);
  await plain.waitForTimeout(200);
  expect(await plain.evaluate(() => [document.activeElement?.tagName, document.activeElement?.textContent])).toEqual(["BUTTON", label]);
  await plain.locator(".booker-grid button").first().evaluate((b: HTMLButtonElement) => b.click());
  await expect.poll(() => plain.evaluate(() => [document.activeElement?.tagName, document.activeElement?.hasAttribute("data-focus")]))
    .toEqual(["H2", true]);
});
test("the widget mounts again after the host replaces the element's children", async ({ page }) => {
  await frames(page);
  await page.evaluate(() => document.getElementById("plain")!.replaceChildren());
  await expect(page.locator("#plain iframe")).toHaveCount(1);
  await frameById(page, "plain");
});
test("an unthemed embed keeps the 480 px floor; a smaller floor is opt-in", async ({ page }) => {
  const { plain } = await frames(page);
  await expect.poll(() => frameH(page, "plain")).toBeGreaterThanOrEqual(480);
  await expectNoInnerScroll(page, "plain", plain);
  await mountDiv(page, "small", { "data-zs-booking": KEY, "data-zs-min-height": "200" });
  await expect(page.locator("#small iframe")).toHaveCount(1);
  expect(await page.locator("#small iframe").evaluate((el) => getComputedStyle(el).minHeight)).toBe("200px");
  const frame = await frameById(page, "small");
  await expect.poll(async () => {
    const inner = await frame.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
    return Math.abs((await frameH(page, "small")) - Math.max(inner, 200)) <= 1;
  }).toBe(true);
});
