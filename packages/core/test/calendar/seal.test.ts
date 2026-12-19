// G-3 sealed refresh tokens: X25519 + row-bound AAD, migration CHECK parity, and key parsing.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  generateSealKeyPair, openRefreshToken, parseSealPrivateKey, parseSealPublicKey, sealRefreshToken, type SealContext,
} from "../../src/index.js";

const pair = generateSealKeyPair(), pub = parseSealPublicKey(pair.publicKey), priv = parseSealPrivateKey(pair.privateKey);
const row = (): SealContext => ({ tenantId: randomUUID(), connectionId: randomUUID() });
const tok = (n = 103) => `fake-rt.${randomBytes(n).toString("base64url")}`.slice(0, n);
const check = new RegExp(/refresh_token_sealed ~ '([^']+)'/.exec(
  readFileSync(new URL("../../../../supabase/migrations/20261020630000_google_calendar.sql", import.meta.url), "utf8"))![1]!);

describe("sealed refresh tokens and key parsing (G-3)", () => {
  it("round-trips with fresh ephemeral key/IV, binds row AAD/key, and validates key parsing", () => {
    const ctx = row(), val = tok(), s1 = sealRefreshToken(pub, ctx, val), s2 = sealRefreshToken(pub, ctx, val);
    expect([/^zsg1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(s1), s1.includes(val), s1 === s2,
      s1.split(".")[1] === s2.split(".")[1], openRefreshToken(priv, ctx, s1), openRefreshToken(priv, ctx, s2)])
      .toEqual([true, false, false, false, val, val]);
    expect([openRefreshToken(priv, { ...ctx, connectionId: randomUUID() }, s1),
      openRefreshToken(priv, { ...ctx, tenantId: randomUUID() }, s1),
      openRefreshToken(priv, { tenantId: ctx.connectionId, connectionId: ctx.tenantId }, s1),
      openRefreshToken(parseSealPrivateKey(generateSealKeyPair().privateKey), ctx, s1)]).toEqual([null, null, null, null]);
    expect(openRefreshToken(priv, { tenantId: ctx.tenantId.toUpperCase(), connectionId: ctx.connectionId.toUpperCase() }, s1)).toBe(val);

    const k2 = generateSealKeyPair();
    expect([parseSealPublicKey(k2.publicKey).asymmetricKeyType, parseSealPrivateKey(k2.privateKey).asymmetricKeyType,
      k2.publicKey !== pair.publicKey]).toEqual(["x25519", "x25519", true]);
    for (const g of [generateKeyPairSync("ed25519"), generateKeyPairSync("x448"), generateKeyPairSync("ec", { namedCurve: "P-256" })]) {
      expect(() => parseSealPublicKey((g.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64"))).toThrow();
      expect(() => parseSealPrivateKey((g.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"))).toThrow();
    }
    for (const bad of [pair.privateKey, "", "not base64 at all", randomBytes(44).toString("base64")])
      expect(() => parseSealPublicKey(bad)).toThrow();
    for (const bad of [pair.publicKey, "", "not base64 at all", randomBytes(44).toString("base64")])
      expect(() => parseSealPrivateKey(bad)).toThrow();
  });

  it("rejects tampering/malformed shapes and enforces 1..2000 UTF-8 bytes matching the CHECK constraint", () => {
    const ctx = row(), sealed = sealRefreshToken(pub, ctx, tok()), parts = sealed.split(".");
    const flip = (s: string, i: number) => `${s.slice(0, i)}${s[i] === "A" ? "B" : "A"}${s.slice(i + 1)}`;
    for (const idx of [1, 2, 3])
      for (const pos of [0, Math.floor(parts[idx]!.length / 2), parts[idx]!.length - 2])
        expect(openRefreshToken(priv, ctx, parts.map((p, i) => (i === idx ? flip(p, pos) : p)).join(".")), `${idx}@${pos}`).toBeNull();
    for (const v of [sealed.slice(0, -4), `${sealed}AAAA`, "", "zsg1", `zsg2.${parts.slice(1).join(".")}`,
      parts.slice(0, 3).join("."), [...parts, "extra"].join("."), [parts[0], parts[1]!.slice(1), parts[2], parts[3]].join("."),
      [parts[0], parts[1], `${parts[2]}A`, parts[3]].join("."), [parts[0], parts[1], parts[2], "A".repeat(21)].join("."),
      [parts[0], "+".repeat(43), parts[2], parts[3]].join("."), [parts[0], "A".repeat(43), parts[2], parts[3]].join("."),
      `${sealed} `, `zsg1.${"A".repeat(43)}.${"A".repeat(16)}.${"A".repeat(2801)}`])
      expect(openRefreshToken(priv, ctx, v), v.slice(0, 40)).toBeNull();
    for (const bad of ["", "a".repeat(2001), "é".repeat(1001)]) expect(() => sealRefreshToken(pub, ctx, bad)).toThrow(/1 to 2000/);
    for (const val of ["x", "é".repeat(1000), ...[1, 100, 512, 1999, 2000].map((n) => "t".repeat(n))]) {
      const s = sealRefreshToken(pub, ctx, val);
      expect([check.test(s), openRefreshToken(priv, ctx, s)]).toEqual([true, val]);
    }
  });
});
