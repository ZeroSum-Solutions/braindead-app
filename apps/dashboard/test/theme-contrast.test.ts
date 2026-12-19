import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles/theme.css", import.meta.url), "utf8");
const tokens = (selector: string): Record<string, string> => {
  const start = css.indexOf(`${selector} {`); if (start < 0) throw new Error(`No rule for ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
};
const lum = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};
const standsOut = (v: Record<string, string>, fill: string, edge: string, bg: string) =>
  Math.max(contrast(v[fill]!, v[bg]!), contrast(v[edge]!, v[bg]!));
const THEMES = { light: tokens(":root"), dark: tokens(':root[data-theme="dark"]'), "system dark": tokens(':root[data-theme="system"]'),
};
describe("theme contrast (WCAG 1.4.3 / 1.4.11, U2 V-5/V-8/V-19, U3 A-8/A-9)", () => {
  it.each(Object.entries(THEMES))("keeps primary fills legible and controls visible in %s", (theme, v) => {
    for (const fill of ["--primary", "--primary-hover", "--primary-active"]) {
      expect(v[fill], fill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrast(v[fill]!, v["--primary-on"]!), fill).toBeGreaterThanOrEqual(4.5);
    }
    expect([v["--primary-hover"] === v["--primary"], v["--primary-active"] === v["--primary"]]).toEqual([false, false]);
    for (const bg of ["--bg", "--surface"]) expect(standsOut(v, "--segment-track", "--segment-edge", bg), bg).toBeGreaterThanOrEqual(1.2);
    expect(contrast(v["--segment-ring"]!, v["--segment-track"]!)).toBeGreaterThanOrEqual(3);
    expect(contrast(v["--control-on"]!, v["--segment-track"]!)).toBeGreaterThanOrEqual(1.2);
    expect(contrast(v["--border-strong"]!, v["--surface"]!)).toBeGreaterThanOrEqual(3);
    for (const bg of ["--bg", "--tray", "--surface"]) {
      expect(contrast(v["--skeleton"]!, v[bg]!), bg).toBeGreaterThanOrEqual(theme === "light" && bg === "--tray" ? 1.05 : 1.2);
    }
    expect(contrast(v["--danger-solid"]!, v["--danger-on"]!)).toBeGreaterThanOrEqual(4.5);
    expect(lum(v["--danger-on"]!)).toBeGreaterThan(lum(v["--danger-solid"]!));
  });
  it("matches system dark tokens to dark", () => { for (const tok of [
      "--primary", "--primary-on", "--primary-hover", "--primary-active", "--segment-track",
      "--segment-edge", "--segment-ring", "--control-on", "--skeleton", "--danger-solid", "--danger-on",
    ]) expect(THEMES["system dark"][tok], tok).toBe(THEMES.dark[tok]);
  });
});
