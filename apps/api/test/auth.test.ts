import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRemoteJWKSet, customFetch, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { AuthUnavailable, createLocalStubSessionCheck } from "@zs/core";
import { createApp } from "../src/app.js";
import { createHs256Verifier, createJwksVerifier, createVerifierFromConfig } from "../src/auth.js";
import { parseServerEnv } from "../src/config.js";
import { signDevToken } from "../src/dev-token.js";
import { api, expectErr, LOCAL_URL } from "./api-test-kit.js";
import { call, clock, createApiHarness, NOW, ORIGIN, SECRET, type ApiHarness } from "./helpers.js";
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });
const nowSec = Math.floor(Date.parse(NOW) / 1000);
const e401 = (res: { status: number; body: unknown }) => expectErr(res, 401, "Unauthorized");
const jwt = (claims: Record<string, unknown>, { iat = nowSec as number | null, exp = nowSec + 600, secret = SECRET } = {}) => {
  const s = new SignJWT({ role: "authenticated", session_id: h.a.sessionId, app_metadata: { tenant_id: h.a.tenantId }, ...claims })
    .setProtectedHeader({ alg: "HS256" }).setSubject(h.a.actorId).setAudience("authenticated").setExpirationTime(exp);
  if (iat !== null) s.setIssuedAt(iat);
  return s.sign(new TextEncoder().encode(secret));
};
const contacts = (opts: Parameters<typeof call>[3] = {}) => api(h.app).get("/v1/crm/contacts", opts);

describe("authentication, claims & CORS", () => {
  it("serves /healthz, rejects bad/missing/expired/forged/unsigned tokens and enforces role/iss/iat/exp/CORS", async () => {
    expect(await call(h.app, "GET", "/healthz")).toMatchObject({ status: 200, body: { ok: true } });
    const miss = await contacts();
    e401(miss);
    expect(miss.headers.get("WWW-Authenticate")).toBe("Bearer");
    const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    for (const opts of [{ headers: { Authorization: `Basic ${h.a.token}` } },
      { token: await signDevToken(SECRET, h.a, { now: () => new Date("2026-10-18T06:00:00.000Z") }, 3600) },
      { token: await signDevToken("another-secret-that-is-32-chars-long!!", h.a, clock, 3600) },
      { token: await jwt({ app_metadata: {} }) }, { token: await jwt({ session_id: undefined }) },
      { token: `${hdr}.${h.a.token.split(".")[1]}.` },
      { token: await jwt({ role: "service_role" }) }, { token: await jwt({ role: "anon" }) }, { token: await jwt({ role: undefined }) },
    ]) e401(await contacts(opts));
    expect((await contacts({ token: await jwt({}) })).status).toBe(200);
    const issuer = "https://example.supabase.co/auth/v1";
    const issV = createHs256Verifier(SECRET, { clock, issuer });
    await expect(issV.verify(await jwt({ iss: issuer }))).resolves.toMatchObject({ tenantId: h.a.tenantId });
    await expect(issV.verify(await jwt({ iss: "https://evil.example/auth/v1" }))).rejects.toThrow("Invalid or missing");
    await expect(issV.verify(await jwt({}))).rejects.toThrow("Invalid or missing");
    for (const [iat, exp, status] of [[nowSec + 1, nowSec + 3601, 200], [nowSec + 60, nowSec + 3660, 200], [nowSec, nowSec + 3600, 200],
      [nowSec + 61, nowSec + 661, 401], [nowSec + 120, nowSec + 720, 401], [null, nowSec + 600, 401],
      [nowSec, nowSec + 3601, 401], [nowSec - 3000, nowSec + 601, 401],
    ] as const) expect((await contacts({ token: await jwt({}, { iat, exp }) })).status).toBe(status);
    e401(await contacts({ token: await signDevToken(SECRET, h.a, clock) }));
    const strict = createHs256Verifier(SECRET, { clock, clockSkewSeconds: 0 });
    await expect(strict.verify(await jwt({}, { iat: nowSec }))).resolves.toMatchObject({ tenantId: h.a.tenantId });
    await expect(strict.verify(await jwt({}, { iat: nowSec + 1, exp: nowSec + 600 }))).rejects.toThrow(/future/);
    expect(() => createHs256Verifier(SECRET, { clock, clockSkewSeconds: -1 })).toThrow(/skew/);
    const raised = createHs256Verifier(SECRET, { clock, maxLifetimeSeconds: 7 * 24 * 3600 });
    await expect(raised.verify(await signDevToken(SECRET, h.a, clock))).resolves.toEqual({
      tenantId: h.a.tenantId, actorId: h.a.actorId, sessionId: h.a.sessionId, expiresAt: expect.any(Number),});
    expect(() => createHs256Verifier(SECRET, { clock, maxLifetimeSeconds: 0 })).toThrow(/positive/);
    const cors = (Origin: string) => call(h.app, "OPTIONS", "/v1/crm/contacts", {
      headers: { Origin, "Access-Control-Request-Method": "POST" },});
    expect((await cors(ORIGIN)).headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect((await cors("https://evil.example")).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("signing method chosen by config", () => {
  let jwks: Server;
  let jwksUrl = "";
  let signingKey: CryptoKey;
  let otherKey: CryptoKey;
  beforeAll(async () => {
    const pair = await generateKeyPair("ES256");
    signingKey = pair.privateKey;
    otherKey = (await generateKeyPair("ES256")).privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "key-1", alg: "ES256", use: "sig" };
    jwks = createServer((req, res) => {
      if (req.url?.startsWith("/broken/")) { res.writeHead(500).end("upstream error"); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((r) => jwks.listen(0, "127.0.0.1", r));
    jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/auth/v1/.well-known/jwks.json`;
  });
  afterAll(async () => { await new Promise<void>((r) => (jwks ? jwks.close(() => r()) : r())); });
  const es256 = (key: CryptoKey) => new SignJWT({
    role: "authenticated", session_id: h.a.sessionId, app_metadata: { tenant_id: h.a.tenantId },
  }).setProtectedHeader({ alg: "ES256", typ: "JWT", kid: "key-1" }).setSubject(h.a.actorId).setAudience("authenticated")
    .setIssuedAt(nowSec).setExpirationTime(nowSec + 600).sign(key);
  const appFor = (env: Record<string, string>, onError?: (e: unknown) => void) => createApp({
    verifier: createVerifierFromConfig(parseServerEnv({ DATABASE_URL: LOCAL_URL, SESSION_CHECK: "local-stub", ...env }).jwt, clock),
    sessionCheck: createLocalStubSessionCheck(h.database.db, clock),
    clock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [] }, ...(onError ? { onError } : {}),});

  it("verifies ES256/HS256 per config and answers 503 Retry-After on JWKS 500 or timeout", async () => {
    const jwksApp = appFor({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl });
    expect((await call(jwksApp, "GET", "/v1/me", { token: await es256(signingKey) })).body)
      .toMatchObject({ tenantId: h.a.tenantId, userId: h.a.actorId, role: "owner" });
    e401(await call(jwksApp, "GET", "/v1/crm/contacts", { token: await es256(otherKey) }));
    e401(await call(jwksApp, "GET", "/v1/crm/contacts", { token: h.a.token }));
    const hsApp = appFor({ JWT_VERIFIER: "hs256", JWT_SECRET: SECRET });
    expect((await call(hsApp, "GET", "/v1/crm/contacts", { token: h.a.token })).status).toBe(200);
    e401(await call(hsApp, "GET", "/v1/crm/contacts", { token: await es256(signingKey) }));
    const reported: unknown[] = [];
    const down = await call(appFor({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl.replace("/auth/v1/", "/broken/auth/v1/") },
      (e) => reported.push(e)), "GET", "/v1/crm/contacts", { token: await es256(signingKey) });
    expectErr(down, 503, "Unavailable");
    expect([down.headers.get("Retry-After"), down.headers.get("WWW-Authenticate"), reported.length]).toEqual(["1", null, 1]);
    expect(reported[0]).toBeInstanceOf(AuthUnavailable);
    const hanging: typeof fetch = (_i, init) => new Promise((_r, rej) => {
      init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
    });
    const slow = await call(createApp({
      verifier: createJwksVerifier(createRemoteJWKSet(new URL(jwksUrl), { [customFetch]: hanging, timeoutDuration: 50 }), { clock }),
      sessionCheck: createLocalStubSessionCheck(h.database.db, clock), clock, db: h.database.db,
      generateId: randomUUID, config: { allowedOrigins: [] },}), "GET", "/v1/crm/contacts", { token: await es256(signingKey) });
    expect([slow.status, slow.headers.get("Retry-After")]).toEqual([503, "1"]);
    e401(await call(jwksApp, "GET", "/v1/crm/contacts", { token: await es256(otherKey) }));
  });
});
