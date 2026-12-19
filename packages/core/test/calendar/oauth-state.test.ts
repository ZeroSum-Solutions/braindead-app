// G-1, G-2, G-8: signed OAuth state, derived PKCE verifier, and channel token. Secrets generated at runtime.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  browserBindingFor, browserKeyMatches, channelToken, CONNECT_STATE_LIFETIME_MS,
  pkceChallenge, pkceVerifier, signConnectState, verifyChannelToken, verifyConnectState, type OAuthState,
} from "../../src/index.js";

const NOW = Date.parse("2026-10-20T09:00:00.000Z"), at = (ms: number) => new Date(ms);
const secret = () => randomBytes(32).toString("hex"), bKey = () => randomBytes(32).toString("base64url");
const state = (over: Partial<OAuthState> = {}): OAuthState => ({
  tenantId: randomUUID(), actorId: randomUUID(), resourceId: randomUUID(), connectionId: randomUUID(),
  browserBinding: browserBindingFor(bKey()), expiresAt: NOW + CONNECT_STATE_LIFETIME_MS, ...over,
});
const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const swaps = (s: string, i: number) => [...ALPHA].filter((c) => c !== s[i]).map((c) => `${s.slice(0, i)}${c}${s.slice(i + 1)}`);

describe("OAuth state, browser binding, PKCE and channel token (G-1, G-2, G-8)", () => {
  it("signs, lower-cases IDs, rotates secrets and enforces millisecond expiry", () => {
    const [old, next] = [secret(), secret()], input = state({ tenantId: randomUUID().toUpperCase(), expiresAt: NOW + 1000 });
    const tok = signConnectState(old, input), lower = { ...input, tenantId: input.tenantId.toLowerCase() };
    expect([tok.length <= 600, /^zgs1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(tok)]).toEqual([true, true]);
    expect(verifyConnectState({ current: old }, tok, at(NOW))).toEqual(lower);
    expect(verifyConnectState({ current: next, previous: old }, tok, at(NOW))).toEqual(lower);
    expect(verifyConnectState({ current: old, previous: undefined }, tok, at(NOW))).toEqual(lower);
    expect(verifyConnectState({ current: next }, tok, at(NOW))).toBeNull();
    expect(verifyConnectState({ current: next, previous: secret() }, tok, at(NOW))).toBeNull();
    expect(verifyConnectState({ current: old }, tok, at(NOW + 999))).toEqual(lower);
    expect([verifyConnectState({ current: old }, tok, at(NOW + 1000)),
      verifyConnectState({ current: old }, tok, at(NOW + 1001))]).toEqual([null, null]);
  });

  it("refuses tampered bodies/tags, invalid signed fields and malformed tokens", () => {
    const key = secret(), tok = signConnectState(key, state()), [pfx, body, tag] = tok.split(".") as [string, string, string];
    for (const i of [0, Math.floor(body.length / 2), body.length - 1])
      for (const c of swaps(body, i).slice(0, 8)) expect(verifyConnectState({ current: key }, `${pfx}.${c}.${tag}`, at(NOW))).toBeNull();
    for (const c of [...swaps(tag, 42), ...swaps(tag, 0).slice(0, 8)])
      expect(verifyConnectState({ current: key }, `${pfx}.${body}.${c}`, at(NOW))).toBeNull();
    const forge = (fields: unknown) => {
      const b = Buffer.from(typeof fields === "string" ? fields : JSON.stringify(fields)).toString("base64url");
      return `zgs1.${b}.${createHmac("sha256", key).update(`zgs1.${b}`).digest().toString("base64url")}`;
    };
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()], bind = browserBindingFor(bKey());
    expect(verifyConnectState({ current: key }, forge([...ids, bind, NOW + 1000]), at(NOW))).not.toBeNull();
    for (const f of [[...ids, NOW + 1000], [...ids, bind], [...ids, bind, NOW + 1000, "extra"],
      [...ids.slice(0, 3), "not-a-uuid", bind, NOW + 1000], [ids[0]!.toUpperCase(), ...ids.slice(1), bind, NOW + 1000],
      [...ids.slice(0, 3), 7, bind, NOW + 1000], [...ids, bind.slice(1), NOW + 1000], [...ids, `${bind.slice(0, 42)}+`, NOW + 1000],
      [...ids, null, NOW + 1000], [...ids, bind, String(NOW + 1000)], [...ids, bind, NOW + 1000.5],
      [...ids, bind, Number.MAX_SAFE_INTEGER + 2], { tenantId: ids[0] }, "not json", "null"])
      expect(verifyConnectState({ current: key }, forge(f), at(NOW)), JSON.stringify(f)).toBeNull();
    for (const v of ["", "zgs1.", body, `zgs2.${body}.${tag}`, `zgs1.${body}`, `zgs1.${body}.${tag}.x`,
      `zgs1.${body}.${tag.slice(1)}`, `zgs1.${body}.${tag}A`, `zgs1.${body}=.${tag}`, `zgs1..${tag}`,
      `zgs1.${body}.${"+".repeat(43)}`, `zgs1.${"A".repeat(600)}.${tag}`, ` ${tok}`])
      expect(verifyConnectState({ current: key }, v, at(NOW)), v.slice(0, 30)).toBeNull();
  });

  it("checks browser binding, RFC 7636 PKCE verifier/challenge and channel tokens", () => {
    const k = bKey(), bound = state({ browserBinding: browserBindingFor(k) });
    expect(bound.browserBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(bound.browserBinding).toBe(createHash("sha256").update(k).digest("base64url"));
    expect(browserKeyMatches(bound, k)).toBe(true);
    for (const v of [undefined, "", bound.browserBinding, bKey(), k.slice(1), `${k}A`, `${k.slice(0, 42)}é`,
      ` ${k.slice(1)}`, k.toUpperCase()]) expect(browserKeyMatches(bound, v)).toBe(v === k);

    const s = secret(), id = randomUUID(), verifier = pkceVerifier(s, id);
    expect([/^[A-Za-z0-9._~-]{43}$/.test(verifier), pkceVerifier(s, id.toUpperCase())]).toEqual([true, verifier]);
    expect([pkceVerifier(s, randomUUID()) === verifier, pkceVerifier(secret(), id) === verifier]).toEqual([false, false]);
    expect(pkceChallenge(verifier)).toBe(createHash("sha256").update(verifier, "ascii").digest("base64url"));
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");

    const tok = channelToken(s, id);
    expect([/^[A-Za-z0-9_-]{43}$/.test(tok), channelToken(s, id.toUpperCase()), verifyChannelToken(s, id, tok)])
      .toEqual([true, tok, true]);
    expect([verifyChannelToken(s, randomUUID(), tok), verifyChannelToken(secret(), id, tok),
      verifyChannelToken(s, id.toUpperCase(), tok), verifyChannelToken(s, "channel-1", channelToken(s, "channel-1"))])
      .toEqual([false, false, false, false]);
    for (const v of [undefined, "", tok.slice(1), `${tok}A`, `${tok.slice(0, 42)}${tok[42] === "A" ? "B" : "A"}`,
      `${tok.slice(0, 42)}é`, `${tok.slice(0, 41)}é`]) expect(verifyChannelToken(s, id, v)).toBe(false);
  });
});
