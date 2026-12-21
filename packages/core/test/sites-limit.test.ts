import { describe, expect, it } from "vitest";
import { forEachLimited } from "../src/sites/limit.js";

describe("forEachLimited", () => {
  it("caps concurrency at the limit and rejects with the first error", async () => {
    let inFlight = 0, peak = 0;
    const done: number[] = [], items = Array.from({ length: 40 }, (_, i) => i);
    await forEachLimited(items, 12, async (item) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight -= 1;
      done.push(item);
    });
    expect(peak).toBe(12);
    expect(done.sort((a, b) => a - b)).toEqual(items);
    await expect(forEachLimited([1, 2, 3], 2, async (i) => { if (i === 2) throw new Error("two"); })).rejects.toThrow("two");
  });
});
