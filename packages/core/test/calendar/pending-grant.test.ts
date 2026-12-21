// G-2: the grant the OAuth callback stages for the owner to confirm.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { PENDING_GRANT_PATTERN } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import {
  browserBindingFor, generateSealKeyPair, MAX_PENDING_GRANT_LENGTH, parseSealPublicKey, PENDING_GRANT_LIFETIME_MS,
  sealRefreshToken, signConnectState, signPendingGrant, verifyPendingGrant, type PendingGrant,
} from "../../src/index.js";

const NOW = Date.parse("2026-10-20T09:00:00.000Z"), at = (ms: number) => new Date(ms);
const secret = () => randomBytes(32).toString("hex"), pub = parseSealPublicKey(generateSealKeyPair().publicKey);
const grant = (over: Partial<PendingGrant> = {}): PendingGrant => {
  const tenantId = randomUUID(), connectionId = randomUUID();
  return { tenantId, actorId: randomUUID(), resourceId: randomUUID(), connectionId, accountEmail: "owner@calendar.test",
    scope: "openid email https://www.googleapis.com/auth/calendar.events",
    refreshTokenSealed: sealRefreshToken(pub, { tenantId, connectionId }, "1//refresh"),
    expiresAt: NOW + PENDING_GRANT_LIFETIME_MS, ...over };
};
const signBody = (k: string, f: unknown) => {
  const b = Buffer.from(JSON.stringify(f)).toString("base64url");
  return `zgg1.${b}.${createHmac("sha256", k).update(`zgg1.${b}`).digest("base64url")}`;
};

describe("a staged grant (G-2)", () => {
  it("signs, lower-cases IDs, rotates, refuses tampering/expiry/OAuth states, validates fields and length", () => {
    const [old, next] = [secret(), secret()], input = grant({ tenantId: randomUUID().toUpperCase() });
    const tok = signPendingGrant(old, input)!;
    expect([PENDING_GRANT_PATTERN.test(tok), tok.length <= MAX_PENDING_GRANT_LENGTH]).toEqual([true, true]);
    expect(verifyPendingGrant({ current: old }, tok, at(NOW))).toEqual({ ...input, tenantId: input.tenantId.toLowerCase() });
    expect(verifyPendingGrant({ current: old }, signPendingGrant(old, grant({ accountEmail: null }))!, at(NOW))?.accountEmail).toBeNull();
    expect(verifyPendingGrant({ current: next, previous: old }, tok, at(NOW))).not.toBeNull();
    expect(verifyPendingGrant({ current: next }, tok, at(NOW))).toBeNull();
    const [, body, tag] = tok.split("."), flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    expect([verifyPendingGrant({ current: old }, `zgg1.${flip(body!, 5)}.${tag}`, at(NOW)),
      verifyPendingGrant({ current: old }, `zgg1.${body}.${flip(tag!, 3)}`, at(NOW)),
      verifyPendingGrant({ current: old }, tok, at(NOW + PENDING_GRANT_LIFETIME_MS))]).toEqual([null, null, null]);
    expect(verifyPendingGrant({ current: old }, tok, at(NOW + PENDING_GRANT_LIFETIME_MS - 1))).not.toBeNull();
    const state = signConnectState(old, { tenantId: randomUUID(), actorId: randomUUID(), resourceId: randomUUID(),
      connectionId: randomUUID(), browserBinding: browserBindingFor(randomBytes(32).toString("base64url")), expiresAt: NOW + 60_000 });
    for (const bad of [undefined, "", "zgg1.", "zgg1.a.b", `${tok}.x`, tok.replace("zgg1.", "zgs1."),
      "x".repeat(MAX_PENDING_GRANT_LENGTH + 1), state.replace("zgs1.", "zgg1.")])
      expect(verifyPendingGrant({ current: old }, bad, at(NOW))).toBeNull();

    const g = grant();
    const fs = [g.tenantId, g.actorId, g.resourceId, g.connectionId, g.accountEmail, g.scope, g.refreshTokenSealed, g.expiresAt];
    const set = (i: number, v: unknown) => fs.map((x, idx) => (idx === i ? v : x));
    expect(verifyPendingGrant({ current: old }, signBody(old, fs), at(NOW))).not.toBeNull();
    for (const bad of [fs.slice(0, 7), [...fs, "extra"], { ...fs }, set(0, "not-a-uuid"), set(3, 7),
      set(4, "x"), set(6, "1//plain-token"), set(7, String(g.expiresAt)), set(7, 1.5)])
      expect(verifyPendingGrant({ current: old }, signBody(old, bad), at(NOW))).toBeNull();
    expect(signPendingGrant(old, grant({ scope: "s".repeat(MAX_PENDING_GRANT_LENGTH) }))).toBeNull();
    const base = signPendingGrant(old, grant({ scope: "" }))!;
    const longest = signPendingGrant(old, grant({ scope: "s".repeat(Math.floor((MAX_PENDING_GRANT_LENGTH - base.length) / 4) * 3) }))!;
    expect([longest.length > MAX_PENDING_GRANT_LENGTH - 4, PENDING_GRANT_PATTERN.test(longest)]).toEqual([true, true]);
  });
});
