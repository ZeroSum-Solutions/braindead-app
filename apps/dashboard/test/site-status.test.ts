// Site screen status (U3 A-1..A-3), unlimited paste fields (U3-10), and single-flight (U3-4).
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LIMITS, type Draft } from "../src/components/site/draft";
import { releaseMeta, singleFlight, siteStatus, withSite } from "../src/components/site/site-status";
import { DraftFields } from "../src/components/site/site-view";

const NOW = Date.parse("2026-10-22T15:00:00.000Z");
const live = { number: 4, createdAt: "2026-09-22T15:00:00.000Z" };
const CUR = { tone: "neutral", label: "Current" } as const;
const LIVE = { tone: "success", label: "Live" } as const;
const INFO = (label: string) => ({ tone: "info", label }) as const;
const WARN = (label: string) => ({ tone: "warn", label }) as const;
const NEUT = (label: string) => ({ tone: "neutral", label }) as const;
const r = ( published: boolean, lv: typeof live | "loading" | "error", edge: "synced" | "pending" | "error" | "loading",
  open: { inFlight: boolean } | null, badge: object, summary: string, note: string | null, current: object,
) => [{ published, live: lv, edge, open, now: NOW }, { badge, summary, note, current }] as const;

describe("site status", () => { it.each([
    r(true, live, "synced", null, LIVE, "Version 4 is live. First published 30 days ago.", null, LIVE),
    r(true, live, "pending", null, INFO("Updating"), "Your site still shows the previous version. Version 4 is on its way.",
      "Saved, but your site still shows the previous version.", CUR),
    r(true, live, "error", null, NEUT("Not checked"), "Version 4 is published. Your site could not be checked.",
      "Could not check whether your site shows the current version.", CUR),
    r(true, live, "loading", null, NEUT("Checking"), "Version 4 is published. Checking your site.", null, CUR),
    r(true, live, "synced", { inFlight: true }, INFO("Publishing"), "Version 4 is live. Your changes are on their way.", null, LIVE),
    r(true, live, "synced", { inFlight: false }, WARN("Not confirmed"),
      "Version 4 is live. Your last publish got no answer. Open Edit site to finish it.", null, LIVE),
    r(false, "loading", "loading", { inFlight: false }, WARN("Not confirmed"),
      "Your first publish got no answer. Open Edit site to finish it.", null, CUR),
    r(false, "loading", "loading", null, WARN("Not published"), "Write your first page and publish it.", null, CUR),
    r(true, "loading", "loading", null, NEUT("Checking"), "Loading the current version.", null, CUR),
    r(true, "error", "loading", null, NEUT("Not checked"), "Could not load the current version.", null, CUR),
  ])("reports status %#", (input, want) => { expect(siteStatus(input)).toEqual(want); });

  it("handles loading/error live guard, releaseMeta, DraftFields, singleFlight, and withSite", () => {
    for (const v of ["loading", "error"] as const) {
      expect(siteStatus({ published: true, live: v, edge: "synced", open: null, now: NOW }).badge.label).not.toBe("Live");
    }
    expect([releaseMeta(live, NOW), releaseMeta({ createdAt: new Date(NOW).toISOString() }, NOW)])
      .toEqual(["First published 30 days ago", "First published just now"]);
    const render = (change: Partial<Draft>) => renderToString(h(DraftFields, {
      draft: { title: "Site", tagline: "", sections: [], ...change },
      onEdit: () => undefined, onEditSection: () => undefined, onRemove: () => undefined, }));
    const bad = render({ title: "T".repeat(LIMITS.title + 30), sections: [{ key: 1, heading: "Visit", body: "Open daily." }] });
    expect(bad).not.toMatch(/maxlength/i);
    expect(bad).toMatch(/id="site-title"[^>]*aria-invalid="true"|aria-invalid="true"[^>]*id="site-title"/);
    expect(render({ title: "Site" })).not.toContain("aria-invalid=");
    const flight = singleFlight(); const calls: (() => void)[] = [];
    expect([flight.run((d) => calls.push(d)), flight.run((d) => calls.push(d)), calls.length]).toEqual([true, false, 1]);
    calls[0]!(); expect([flight.run((d) => calls.push(d)), calls.length]).toEqual([true, 2]);
    const site = (id: string, currentReleaseId: string | null, pointerVersion: number) => ({
      id, name: "Site", currentReleaseId, pointerVersion, hosts: [] as string[],
      createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", });
    const other = site("22222222-2222-4222-8222-222222222222", null, 0);
    const before = site("11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 1);
    const after = { ...before, currentReleaseId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", pointerVersion: 2 };
    expect([withSite([before, other], after), withSite([after, other], before), withSite(undefined, after)])
      .toEqual([[after, other], [after, other], undefined]);
  });
});
