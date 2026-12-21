import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openToken, parseSealKeys, sealToken, SealError } from "../../src/shopify/seal.js";
import { verifyIdToken, type IdTokenConfig } from "../../src/shopify/id-token.js";
import { verifyWebhookHmac } from "../../src/shopify/webhook.js";

const KEY_A = Buffer.alloc(32, 1).toString("base64"); const KEY_B = Buffer.alloc(32, 2).toString("base64");
const SECRET = "s".repeat(40); const CLIENT = "client123";
const NOW = new Date("2026-11-07T12:00:00Z"); const T = Math.floor(NOW.getTime() / 1000);
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: Record<string, unknown>, o: { secret?: string; alg?: string } = {}) => {
  const h = b64({ alg: o.alg ?? "HS256", typ: "JWT" }); const b = b64(claims);
  return `${h}.${b}.${createHmac("sha256", o.secret ?? SECRET).update(`${h}.${b}`).digest("base64url")}`;
};
const good = (over: Record<string, unknown> = {}) => ({ iss: "https://shop-a.myshopify.com/admin",
  dest: "https://shop-a.myshopify.com", aud: CLIENT, sub: "42", exp: T + 50, nbf: T - 5, iat: T - 5, jti: "j-1", sid: "sid", ...over });
const cfg: IdTokenConfig = { clientId: CLIENT, secrets: { current: SECRET }, now: () => NOW };

describe("Shopify crypto: seal, ID token, webhook HMAC (C-21, C-22, C-24, S3, S8)", () => {
  it("seals with fresh nonce, rotates, validates keys, and refuses cross-shop/column/tamper/wrong-key", () => {
    const keys = parseSealKeys({ current: KEY_A, currentId: "k1" });
    const aad = { shopId: "gid://shopify/Shop/1", column: "access" as const };
    const a = sealToken(keys, aad, "shpat_secret_value"); const b = sealToken(keys, aad, "shpat_secret_value");
    const rot = parseSealKeys({ current: KEY_B, currentId: "k2", previous: KEY_A, previousId: "k1" });
    const flipped = { ...a, text: a.text.slice(0, -2) + (a.text.endsWith("AA") ? "BB" : "AA") };
    expect([a.keyId, a.text.includes("shpat_secret_value"), a.text === b.text, openToken(keys, aad, a),
      openToken(rot, aad, a), sealToken(rot, aad, "n").keyId])
      .toEqual(["k1", false, false, "shpat_secret_value", "shpat_secret_value", "k2"]);
    expect(() => parseSealKeys({ current: Buffer.alloc(16).toString("base64"), currentId: "k1" })).toThrow();
    expect(() => parseSealKeys({ current: KEY_A, currentId: "k1", previous: KEY_B, previousId: "k1" })).toThrow();
    for (const [k, ctx, v] of [[keys, { ...aad, shopId: "gid://shopify/Shop/2" }, a],
      [keys, { ...aad, column: "refresh" as const }, a], [keys, aad, flipped],
      [parseSealKeys({ current: KEY_B, currentId: "k1" }), aad, a]] as const) expect(() => openToken(k, ctx, v)).toThrow(SealError);
  });

  it("verifies ID tokens, 9s skew, rotation, and webhook HMAC", () => {
    const raw = Buffer.from('{"shop_domain":"shop-a.myshopify.com"}');
    const hm = (s = SECRET) => createHmac("sha256", s).update(raw).digest("base64");
    expect([verifyIdToken(cfg, jwt(good())), verifyIdToken(cfg, jwt(good({ exp: T - 9 }))).ok,
      verifyIdToken(cfg, jwt(good({ nbf: T + 9 }))).ok,
      verifyIdToken({ ...cfg, secrets: { current: "n".repeat(40), previous: SECRET } }, jwt(good())).ok,
      verifyWebhookHmac({ current: SECRET }, raw, hm()), verifyWebhookHmac({ current: "n".repeat(40), previous: SECRET }, raw, hm()),
      verifyWebhookHmac({ current: SECRET }, Buffer.from('{"shop_domain":"shop-b.myshopify.com"}'), hm())]).toEqual([
      { ok: true, shopDomain: "shop-a.myshopify.com", jti: "j-1", expiresAt: new Date((T + 50) * 1000), userId: "42" },
      true, true, true, true, true, false,]);
    for (const bad of [hm("y".repeat(40)), null, "", "abc", hm().replace(/.$/, "!")]) {
      expect(verifyWebhookHmac({ current: SECRET }, raw, bad)).toBe(false);
    } });

  it.each([
    ["wrong secret", jwt(good(), { secret: "x".repeat(40) })], ["alg none", jwt(good(), { alg: "none" })],
    ["alg HS512", jwt(good(), { alg: "HS512" })], ["wrong audience", jwt(good({ aud: "other" }))],
    ["expired", jwt(good({ exp: T - 11 }))], ["not yet valid", jwt(good({ nbf: T + 11 }))],
    ["host mismatch", jwt(good({ iss: "https://shop-b.myshopify.com/admin" }))],
    ["dest not myshopify", jwt(good({ dest: "https://evil.example.com", iss: "https://evil.example.com/admin" }))],
    ["dest with path", jwt(good({ dest: "https://shop-a.myshopify.com/x" }))], ["no sub", jwt(good({ sub: undefined }))],
    ["no jti", jwt(good({ jti: undefined }))], ["not a jwt", "abc"], ["four parts", `${jwt(good())}.x`],
    ["oversized", jwt(good({ pad: "x".repeat(9000) }))],
  ])("refuses ID token %s", (_n, value) => { expect(verifyIdToken(cfg, value).ok).toBe(false); });
});
