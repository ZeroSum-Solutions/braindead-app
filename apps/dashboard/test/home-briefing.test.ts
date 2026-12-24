// The briefing on Home: every line and its link, the first setup step, quiet, loading and failed (inbox-home.md H-9..H-13).
import type { QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import * as C from "@zs/contracts";
import { BRIEFING_HREF } from "../src/components/home/briefing-card";
import { HomeView } from "../src/components/home/home-view";
import { ApiError } from "../src/lib/api";
import { expectHas, expectLacks, NY, plainText } from "./fixture-kit";
import { failQuery, keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/" }));
const BASE: C.HomeBriefing = { asOf: "2026-10-20T13:00:00.000Z", zone: NY, since: "2026-10-19T13:00:00.000Z", opened: true,
  lines: [], setup: null };
const STEP = { setup: { step: "choose_template", text: C.BRIEFING_SETUP_STEPS.choose_template, target: "setup" } } as const;
const home = (fill: (c: QueryClient) => void) => {
  const page = renderScreen(h(HomeView), { fill: (c) => {
    c.setQueryData(keys.resources, [{ id: "r", name: "Bench", timeZone: NY, slotLengthMinutes: 30 }]);
    c.setQueryData(keys.setup, { templates: [], applied: null, suggestedTimeZone: null }); fill(c);
  } });
  const from = page.indexOf('data-testid="briefing"'), rest = page.slice(from), line = rest.indexOf('data-testid="setup-line"');
  const to = line > 0 ? line : rest.indexOf('aria-label="Needs you now"');
  expect([from > 0, to > 0, page.slice(0, from).includes("setup-line")]).toEqual([true, true, false]); // The briefing comes first.
  return { page, tray: page.slice(page.lastIndexOf("<section", from), from + to) };
};
const shown = (b: Partial<C.HomeBriefing>) => home((c) => c.setQueryData(keys.briefing(NY), { ...BASE, ...b }));

describe("the briefing on Home", () => {
  it("shows every line with its figure and links each to its screen", () => {
    const lines = C.BRIEFING_LINE_KINDS.map((kind, i) => C.briefingLine(kind, i + 2)), { tray, page } = shown({ lines });
    for (const l of lines) {
      const row = new RegExp(`<li data-testid="briefing-${l.kind}".*?</li>`, "s").exec(tray)![0];
      expect([plainText(row).trim(), /href="([^"]+)"/.exec(row)![1]]).toEqual([l.text, BRIEFING_HREF[l.target]]);
    }
    expect(plainText(tray)).toMatch(/New leads and agent work since Mon, Oct 19\s?, 9:00 AM\s?\./);
    expect(page).toContain('data-testid="setup-line"');
    expect(tray).not.toContain("Read aloud"); // No voice on the server; the browser test reads it aloud.
  });

  it("shows the next setup step once when there is no data, and says so when nothing is new", () => {
    for (const [step, text] of Object.entries(C.BRIEFING_SETUP_STEPS)) {
      const { tray, page } = shown({ setup: { step: step as C.BriefingSetupStep, text, target: "setup" } });
      expectHas(plainText(tray), [text]);
      expect(tray).toContain('href="/setup"');
      expectLacks(tray, ["New leads and agent work"]);
      expect(page).not.toContain('data-testid="setup-line"');
    }
    expectHas(plainText(shown({}).tray), [C.BRIEFING_QUIET, "New leads and agent work since"]);
  });

  it("says that it is loading, and offers a retry instead of old figures when a read fails", () => {
    expect(home(() => undefined).tray).toContain('aria-label="Loading your briefing"');
    const down = new ApiError("server", "We could not reach the server.", 503), [lines, { setup }] = [[C.briefingLine("threads", 4)], STEP];
    for (const old of [undefined, { ...BASE, lines }, { ...BASE, setup }]) {
      const { tray, page } = home((c) => {
        failQuery(c, keys.briefing(NY), down); c.getQueryCache().find({ queryKey: keys.briefing(NY) })!.setState({ data: old });
      });
      expectHas(plainText(tray), ["Your briefing", "We could not reach the server.", "Try again"]);
      expectLacks(tray, ["4 conversations", 'href="/setup"']);
      expect(page).toContain('data-testid="setup-line"'); // The step is still said somewhere.
    }
  });
});
