import { plainSiteSpecSchema, publishSiteRequestSchema } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { cut, draftFrom, draftProblem, LIMITS, MAX_REQUEST_BYTES, specFrom, type Draft } from "../src/components/site/draft";

const BASELINE = "5b0c7d2e-41a6-4f3b-9c55-8e2f6a1d3b70";
const draft = (change: Partial<Draft> = {}): Draft => ({ title: "Halden & Rowe", tagline: "", sections: [], ...change });
const sec = (heading: string, body: string) => ({ key: 1, heading, body });

describe("site draft", () => { it("builds drafts from site name or live plain spec, keeping surrogate pairs whole", () => {
    const long = draftFrom(undefined, `  ${"R".repeat(150)}  `);
    expect([long.title.length, plainSiteSpecSchema.safeParse(specFrom(long)).success]).toEqual([LIMITS.title, true]);
    expect([cut(`${"a".repeat(119)}💎`, 120), draftFrom(undefined, "Halden & Rowe").title]).toEqual(["a".repeat(119), "Halden & Rowe"]);
    const live = { kind: "plain", title: "Shop", tagline: "Rings", sections: [{ heading: "A", body: "B" }, { heading: 1 }, "x"] };
    expect(specFrom(draftFrom(live, "Name")))
      .toEqual({ kind: "plain", title: "Shop", tagline: "Rings", sections: [{ heading: "A", body: "B" }] });
  });

  it.each([ [{ title: "  " }, "Add a site title first."],
    [{ title: "T".repeat(121) }, "Shorten the site title to 120 characters."], [{ title: ` ${"T".repeat(120)} ` }, null],
    [{ tagline: "t".repeat(201) }, "Shorten the tagline to 200 characters."],
    [{ sections: [sec("Visit", " ")] }, "Each section needs a heading and some text."],
    [{ sections: [sec("h".repeat(121), "Body")] }, "Shorten each section heading to 120 characters."],
    [{ sections: [sec("Visit", "b".repeat(2001))] }, "Shorten each section's text to 2,000 characters."],
  ])("checks field limit %#", (change, expected) => { expect(draftProblem(draft(change), null)).toBe(expected); });

  it("enforces schema parity and the 64 KiB UTF-8 publish body limit", () => {
    const ok = draft({ tagline: "t".repeat(200), sections: [sec("h".repeat(120), "b".repeat(2000))] });
    expect([draftProblem(ok, BASELINE), plainSiteSpecSchema.safeParse(specFrom(ok)).success]).toEqual([null, true]);
    const make = (ch: string) =>
      draft({ sections: Array.from({ length: 20 }, (_, key) => ({ key, heading: "Workshop", body: ch.repeat(2000) })) });
    expect(draftProblem(make("a"), BASELINE)).toBeNull();
    const big = make("鋳");
    expect(draftProblem(big, BASELINE)).toMatch(/^This page holds more text than one publish can carry\./);
    const body = JSON.stringify({ spec: specFrom(big), expectedCurrentReleaseId: BASELINE });
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(MAX_REQUEST_BYTES);
    expect(publishSiteRequestSchema.safeParse(JSON.parse(body)).success).toBe(true);
  });
});
