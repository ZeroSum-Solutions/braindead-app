import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bookingPageSnippets, signBookingKey, trimTrailingSlashes, verifyBookingKey } from "../src/index.js";

const CUR = ["unit", "current", "c".repeat(32)].join("-"), PREV = ["unit", "previous", "p".repeat(32)].join("-");

describe("public booking keys (P-2) and snippets (P-14)", () => {
  it("round-trips, rotates, rejects tampered keys, trims slashes linearly", () => {
    const ref = { tenantId: randomUUID(), pageId: randomUUID() }, key = signBookingKey(CUR, ref), old = signBookingKey(PREV, ref);
    expect(key).toMatch(/^zsb1_[A-Za-z0-9_-]{64}$/);
    expect([verifyBookingKey({ current: CUR }, key), signBookingKey(CUR, { tenantId: ref.tenantId.toUpperCase(), pageId: ref.pageId }),
      verifyBookingKey({ current: CUR, previous: PREV }, old), verifyBookingKey({ current: CUR }, old)])
      .toEqual([ref, key, ref, null]);
    const sw = Buffer.from(key.slice(5), "base64url");
    sw.set(Buffer.from(randomUUID().replaceAll("-", ""), "hex"), 16);
    for (const bad of ["", "zsb1_", key.slice(0, -1), `${key}A`, key.replace("zsb1_", "zsb2_"), `zsb1_${sw.toString("base64url")}`,
      key.slice(0, -1) + (key.endsWith("A") ? "B" : "A"), key.slice(0, -1) + (key.endsWith("w") ? "x" : "w")])
      expect(verifyBookingKey({ current: CUR }, bad)).toBeNull();
    const run = "/".repeat(200_000);
    expect([trimTrailingSlashes("https://book.example.com///"), trimTrailingSlashes("///"),
      trimTrailingSlashes("https://book.example.com"), trimTrailingSlashes(`${run}x`),
      bookingPageSnippets("https://book.example.com/", "zsb1_k").bookingUrl])
      .toEqual(["https://book.example.com", "", "https://book.example.com", `${run}x`, "https://book.example.com/book/zsb1_k"]);
  });
});
