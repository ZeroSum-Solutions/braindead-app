// Connections A-8: `pnpm connections:check-catalog` against in-process fake Composio.
import { describe, expect, it } from "vitest";
import { runCatalogCheck } from "../src/connections/check-catalog.js";
import { FakeComposio } from "../../../packages/core/test/connections/fake-composio.js";
const KEY = ["ck", "preview", "z".repeat(24)].join("_");
const run = async (env: Record<string, string>, fake = new FakeComposio()) => {
  const lines: string[] = [];
  const code = await runCatalogCheck({ env, fetch: fake.fetch, write: (l) => { lines.push(l); } });
  return { code, text: lines.join("\n"), fake };
};

describe("connections:check-catalog (A-8)", () => {
  it("exits 2 without key or non-https URL, 0 on match, 1 on mismatch without printing key", async () => {
    const missing = await run({});
    expect([missing.code, missing.fake.calls.length, /COMPOSIO_API_KEY/.test(missing.text)]).toEqual([2, 0, true]);
    expect((await run({ COMPOSIO_API_KEY: KEY, COMPOSIO_BASE_URL: "http://composio.test" })).code).toBe(2);
    const fake = new FakeComposio();
    const ok = await run({ COMPOSIO_API_KEY: KEY, COMPOSIO_BASE_URL: "https://composio.test/api/v3.1" }, fake);
    expect([ok.code, fake.calls.every((c) => c.apiKey === KEY)]).toEqual([0, true]);
    fake.tools.set("SHOPIFY_GET_ORDER", { toolkit: "shopify", versions: ["20990101_00"] });
    const bad = await run({ COMPOSIO_API_KEY: KEY, COMPOSIO_BASE_URL: "https://composio.test/api/v3.1" }, fake);
    const report = JSON.parse(bad.text) as { ok: boolean; results: { slug: string; problem: string | null }[] };
    expect([bad.code, report.ok, report.results.find((r) => r.slug === "SHOPIFY_GET_ORDER")!.problem,
      (ok.text + bad.text).includes(KEY)]).toEqual([1, false, "version_missing", false]);
  });
});
