import { expect, test, type Page } from "@playwright/test";

const bg = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
const bar = (page: Page) => page.locator('meta[name="theme-color"]').first();
const expectDark = async (page: Page) => {
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(bar(page)).toHaveAttribute("content", "#0e0e11");
};

test.describe("theme", () => {
  test("light is the default, and Dark in Settings sticks across a reload", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error" && /hydrat|Minified React error #(418|422|423|425)/i.test(m.text())) errors.push(m.text());
    });
    await page.goto("/account/settings");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    expect(await bg(page)).toBe("rgb(255, 255, 255)");
    const theme = page.getByRole("group", { name: "Theme" });
    await theme.getByRole("button", { name: "Dark" }).click();
    await expectDark(page);
    expect(await bg(page)).toBe("rgb(14, 14, 17)");
    await page.reload();
    await expect(theme.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true");
    await expect(bar(page)).toHaveAttribute("content", "#0e0e11");
    expect(errors).toEqual([]);
  });

  test("the saved theme is on the page before any script of ours runs", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("zs-theme", "dark"));
    await page.route(/\/_next\/static\/.*\.js$/, (route) => route.abort());
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    expect(await bg(page)).toBe("rgb(14, 14, 17)");
  });

  test("a choice made in another tab applies here too", async ({ page, context }) => {
    await page.goto("/");
    const other = await context.newPage();
    await other.goto("/account/settings");
    await other.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Dark" }).click();
    await expectDark(page);
  });

  test("Match device follows the system colour scheme, browser bars included", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("zs-theme", "system"));
    await page.goto("/");
    expect(await bg(page)).toBe("rgb(14, 14, 17)");
    await expect(bar(page)).toHaveAttribute("content", "#0e0e11");
    await page.emulateMedia({ colorScheme: "light" });
    expect(await bg(page)).toBe("rgb(255, 255, 255)");
    await expect(bar(page)).toHaveAttribute("content", "#ffffff");
  });
});
