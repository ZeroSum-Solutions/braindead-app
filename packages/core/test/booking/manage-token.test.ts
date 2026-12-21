// Manage tokens (BS-1): round trip, tamper, secrets, expiry, canonical form.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { manageTokenSchema } from "@zs/contracts";
import { manageExpiry, signManageToken, verifyManageToken } from "../../src/booking/manage-token.js";

const SECRET = "s".repeat(40), OTHER = "t".repeat(40);
const ref = () => ({ tenantId: randomUUID(), bookingId: randomUUID(), expiresAt: 1_800_000_000 });

describe("manage tokens (BS-1)", () => {
  it("round-trips canonically (case-insensitive IDs) and supports secret rotation", () => {
    const given = ref(), token = signManageToken(SECRET, given);
    expect(token).toMatch(/^zsm1_[A-Za-z0-9_-]{70}$/);
    expect(manageTokenSchema.safeParse(token).success).toBe(true);
    expect(verifyManageToken({ current: SECRET }, token)).toEqual(given);
    const up = { ...given, tenantId: given.tenantId.toUpperCase(), bookingId: given.bookingId.toUpperCase() };
    expect(signManageToken(SECRET, up)).toBe(token);
    const other = signManageToken(OTHER, ref());
    expect(verifyManageToken({ current: SECRET }, other)).toBeNull();
    expect(verifyManageToken({ current: SECRET, previous: OTHER }, other)).not.toBeNull();
    expect(verifyManageToken({ current: SECRET, previous: undefined }, other)).toBeNull();
  });

  it("refuses single-char flips, spliced IDs, malformed text, and non-canonical trailing bits", () => {
    const token = signManageToken(SECRET, ref()), body = token.slice(5);
    for (let i = 0; i < body.length; i++) {
      const flipped = body[i] === "A" ? "B" : "A";
      expect(verifyManageToken({ current: SECRET }, `zsm1_${body.slice(0, i)}${flipped}${body.slice(i + 1)}`), `char ${i}`).toBeNull();
    }
    const foreign = signManageToken(SECRET, { ...ref(), tenantId: randomUUID() });
    expect(verifyManageToken({ current: SECRET }, `zsm1_${body.slice(0, 22)}${foreign.slice(27, 48)}${body.slice(43)}`)).toBeNull();
    const bads = ["", "zsm1_", "zsm1_abc", `zsm1_${"A".repeat(70)}`, `zsm2_${"A".repeat(70)}`,
      `zsm1_${"A".repeat(71)}`, `zsm1_${"!".repeat(70)}`, "x".repeat(10_000)];
    for (const bad of bads) expect(verifyManageToken({ current: SECRET }, bad)).toBeNull();
    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    expect(verifyManageToken({ current: SECRET }, token.slice(0, -1) + alpha[(alpha.indexOf(token.at(-1)!) + 1) % 64]!)).toBeNull();
  });

  it("computes ceiling expiry seconds and rejects expiries outside uint32", () => {
    expect(manageExpiry("2026-11-02T09:00:00.000Z")).toBe(Date.parse("2026-11-02T09:00:00.000Z") / 1000);
    expect(manageExpiry(new Date("2026-11-02T09:00:00.001Z"))).toBe(Date.parse("2026-11-02T09:00:00.000Z") / 1000 + 1);
    for (const expiresAt of [-1, 2 ** 32, 1.5]) expect(() => signManageToken(SECRET, { ...ref(), expiresAt })).toThrow(RangeError);
  });
});
