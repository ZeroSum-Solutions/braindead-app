import { describe, expect, it } from "vitest";
import { safeNextUrl } from "../src/lib/safe-next";

const ORIGIN = "http://127.0.0.1:3218";
const HOME = `${ORIGIN}/`;

describe("safeNextUrl", () => { it.each([ "//evil", "/\\evil", "\\\\evil", "/\t/evil", "/\n/evil", "/\r\n/evil", "\t//evil", "\n//evil",
    " //evil", "javascript:alert(1)", "JaVaScRiPt:alert(1)", "https://evil", "http:evil", "", null, undefined,
  ])("sends %j home", (next) => { expect(safeNextUrl(next, ORIGIN)).toBe(HOME); });

  it.each([ ["/.//evil", `${ORIGIN}/evil`], ["/foo/..//evil", `${ORIGIN}/evil`], ["/%2e//evil", `${ORIGIN}/evil`],
    ["/%2E//evil", `${ORIGIN}/evil`], ["/./\\/evil", `${ORIGIN}/evil`],
    ["/.//evil.example/?x=1#h", `${ORIGIN}/evil.example/?x=1#h`], ["/%2F%2Fevil", `${ORIGIN}/%2F%2Fevil`],
    ["/customers?x=1#h", `${ORIGIN}/customers?x=1#h`], ["/customers", `${ORIGIN}/customers`],
  ])("keeps %j on this site", (next, expected) => { expect(safeNextUrl(next, ORIGIN)).toBe(expected); });

  it("never resolves off-site for any redirect trick", () => { for (const next of [
      "//evil", "/\\evil", "\\\\evil", "/.//evil", "/foo/..//evil", "/%2e//evil",
      "/%2F%2Fevil", "/\t/evil", "/\n/evil", "javascript:alert(1)", "https://evil", ]) {
      const url = new URL(safeNextUrl(next, ORIGIN), `${ORIGIN}/sign-in`);
      expect(url.origin, next).toBe(ORIGIN);
      expect(url.pathname, next).not.toMatch(/^[/\\]{2}/);
      expect(new URL(`${url.pathname}${url.search}${url.hash}`, "https://elsewhere.test").origin, next).toBe("https://elsewhere.test");
    } });
});
