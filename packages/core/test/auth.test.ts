import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createLocalJWKSet, createRemoteJWKSet, customFetch, exportJWK, generateKeyPair,
  SignJWT, type CryptoKey, type JWK,
} from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuthUnavailable, createJwksVerifier, createVerifierFromConfig, mapError,
  parseJwtEnv, PLACEHOLDER_JWT_SECRET, Unauthenticated, type JwtConfig,
} from "../src/index.js";

const NOW = Date.parse("2026-10-19T08:00:00.000Z"), clock = { now: () => new Date(NOW) };
const SECRET = ["core", "auth", "secret", "x".repeat(32)].join("-");
const principal = { tenantId: randomUUID(), actorId: randomUUID(), sessionId: randomUUID() };
type Signing = { alg: "HS256"; key: Uint8Array } | { alg: "ES256"; key: CryptoKey; kid: string };

const sign = (s: Signing, ttl = 600) => new SignJWT({
  role: "authenticated", session_id: principal.sessionId, app_metadata: { tenant_id: principal.tenantId },
}).setProtectedHeader(s.alg === "HS256" ? { alg: "HS256", typ: "JWT" } : { alg: "ES256", typ: "JWT", kid: s.kid })
  .setSubject(principal.actorId).setAudience("authenticated")
  .setIssuedAt(Math.floor(NOW / 1000)).setExpirationTime(Math.floor(NOW / 1000) + ttl).sign(s.key);

const hs256: Signing = { alg: "HS256", key: new TextEncoder().encode(SECRET) };
const refused = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(Unauthenticated);
let issuer: Signing & { alg: "ES256" }, impostor: Signing & { alg: "ES256" };
let publicJwk: JWK, srv: Server, jwksUrl: string, reqs = 0;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  issuer = { alg: "ES256", key: pair.privateKey, kid: "signing-key-1" };
  impostor = { alg: "ES256", key: (await generateKeyPair("ES256")).privateKey, kid: "signing-key-1" };
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: issuer.kid, alg: "ES256", use: "sig" };
  srv = createServer((req, res) => {
    reqs += 1;
    if (req.url !== "/auth/v1/.well-known/jwks.json") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  jwksUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/auth/v1/.well-known/jwks.json`;
});
afterAll(() => new Promise<void>((r) => (srv ? srv.close(() => r()) : r())));

describe("parseJwtEnv", () => {
  const badUrl = ["http://abcd.supabase.co/auth/v1/.well-known/jwks.json", "http://10.0.0.5/jwks",
    "http://127.0.0.1.nip.io/jwks", "ftp://127.0.0.1/jwks", "file:///etc/jwks.json"];
  it.each([
    ["missing verifier", { JWT_SECRET: SECRET }, /JWT_VERIFIER: JWT_VERIFIER must be hs256 or jwks/],
    ...["", "HS256", "rs256", "none", "jwks,hs256"].map((v): [string, Record<string, string>, RegExp] =>
      [`verifier=${v}`, { JWT_VERIFIER: v, JWT_SECRET: SECRET, JWT_JWKS_URL: "https://example.supabase.co/x" }, /JWT_VERIFIER/]),
    ["hs256 missing secret", { JWT_VERIFIER: "hs256" }, /JWT_SECRET is required/],
    ["hs256 short secret", { JWT_VERIFIER: "hs256", JWT_SECRET: "short-secret" }, /at least 32 characters/],
    ["hs256 placeholder", { JWT_VERIFIER: "hs256", JWT_SECRET: PLACEHOLDER_JWT_SECRET }, /placeholder/],
    ["jwks missing url", { JWT_VERIFIER: "jwks", JWT_SECRET: SECRET }, /JWT_JWKS_URL is required/],
    ...badUrl.map((u): [string, Record<string, string>, RegExp] =>
      [`url ${u}`, { JWT_VERIFIER: "jwks", JWT_JWKS_URL: u }, /must use https/]),
    ["jwks non-url", { JWT_VERIFIER: "jwks", JWT_JWKS_URL: "not a url" }, /must be a URL/],
    ["jwks creds", { JWT_VERIFIER: "jwks", JWT_JWKS_URL: "https://user:pass@abcd.supabase.co/jwks" }, /credentials/],
    ["ttl 0", { JWT_VERIFIER: "hs256", JWT_SECRET: SECRET, JWT_MAX_TTL_SECONDS: "0" }, /JWT_MAX_TTL_SECONDS/],
    ["skew 301", { JWT_VERIFIER: "hs256", JWT_SECRET: SECRET, JWT_CLOCK_SKEW_SECONDS: "301" }, /JWT_CLOCK_SKEW_SECONDS/],
  ])("refuses %s", (_l, env, re) => expect(() => parseJwtEnv(env)).toThrow(re));

  it("never echoes secrets, ignores unused JWKS URL, and accepts https/loopback JWKS URLs", () => {
    expect(() => parseJwtEnv({ JWT_VERIFIER: "hs256", JWT_SECRET: "short-secret" })).toThrow(/^((?!short-secret).)*$/);
    expect(parseJwtEnv({ JWT_VERIFIER: "hs256", JWT_SECRET: SECRET, JWT_JWKS_URL: "http://evil.example/jwks" }))
      .toEqual({ method: "hs256", secret: SECRET, issuer: undefined, maxLifetimeSeconds: 3600, clockSkewSeconds: 60 });
    expect(parseJwtEnv({ JWT_VERIFIER: "hs256", JWT_SECRET: SECRET, JWT_MAX_TTL_SECONDS: "604800", JWT_CLOCK_SKEW_SECONDS: "0" }))
      .toMatchObject({ maxLifetimeSeconds: 604800, clockSkewSeconds: 0 });
    for (const jwksUrl of ["https://abcd.supabase.co/auth/v1/.well-known/jwks.json",
      "http://127.0.0.1:54321/jwks", "http://localhost/jwks", "http://[::1]:9000/jwks"]) {
      expect(parseJwtEnv({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl, JWT_ISSUER: "https://abcd.supabase.co/auth/v1" }))
        .toEqual({ method: "jwks", jwksUrl, issuer: "https://abcd.supabase.co/auth/v1", maxLifetimeSeconds: 3600, clockSkewSeconds: 60 });
    }
  });
});

describe("verifiers and Unauthenticated", () => {
  const remote = (answer: (sig: AbortSignal) => Promise<Response>, timeoutDuration = 5_000) => {
    let fetches = 0;
    const fn = (async (_u: string | URL | Request, i?: RequestInit) => { fetches += 1; return answer(i!.signal!); }) as typeof fetch;
    const url = new URL("https://abcd.supabase.co/auth/v1/.well-known/jwks.json");
    return { v: createJwksVerifier(createRemoteJWKSet(url, { [customFetch]: fn, timeoutDuration }), { clock }), n: () => fetches };
  };
  const expect503 = async (p: Promise<unknown>) => {
    const e = await p.then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(AuthUnavailable);
    expect(mapError(e)).toEqual({ status: 503, body: { error: { code: "Unavailable", message: "Service unavailable", details: {} } } });
  };

  it("verifies hs256, loopback jwks, local JWKS, enforces issuer/expiry/alg", async () => {
    const ok = { ...principal, expiresAt: expect.any(Number) };
    const h = createVerifierFromConfig(parseJwtEnv({ JWT_VERIFIER: "hs256", JWT_SECRET: SECRET }), clock);
    await expect(h.verify(await sign(hs256))).resolves.toEqual(ok);
    await refused(h.verify(await sign(issuer)));
    await refused(h.verify(await sign({ alg: "HS256", key: new TextEncoder().encode(`${SECRET}-other`) })));
    const j = createVerifierFromConfig(parseJwtEnv({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl }), clock), n0 = reqs;
    await expect(j.verify(await sign(issuer))).resolves.toEqual(ok);
    expect(reqs).toBeGreaterThan(n0);
    for (const bad of [impostor, { ...impostor, kid: "unknown-key" }, hs256]) await refused(j.verify(await sign(bad)));
    const late = createVerifierFromConfig(parseJwtEnv({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl }),
      { now: () => new Date(NOW + 601_000) });
    await refused(late.verify(await sign(issuer)));
    const iss = createVerifierFromConfig(
      parseJwtEnv({ JWT_VERIFIER: "jwks", JWT_JWKS_URL: jwksUrl, JWT_ISSUER: "https://abcd.supabase.co/auth/v1" }), clock);
    await refused(iss.verify(await sign(issuer)));
    const badCfg: JwtConfig = { method: "jwks", jwksUrl: "http://abcd.supabase.co/jwks",
      issuer: undefined, maxLifetimeSeconds: 3600, clockSkewSeconds: 60 };
    expect(() => createVerifierFromConfig(badCfg, clock)).toThrow(/https/);
    const loc = createJwksVerifier(createLocalJWKSet({ keys: [publicJwk] }), { clock });
    await expect(loc.verify(await sign(issuer))).resolves.toEqual(ok);
    await refused(loc.verify(await sign(impostor)));
    await refused(loc.verify(await sign(hs256)));
  });

  it("maps JWKS failures to 503, bad tokens to 401 and formats Unauthenticated", async () => {
    const hang = remote((sig) => new Promise((_, rej) => sig.addEventListener("abort", () => rej(sig.reason))), 20);
    await expect503(hang.v.verify(await sign(issuer)));
    expect(hang.n()).toBe(1);
    for (const ans of [
      async () => new Response("err", { status: 500 }), async () => new Response("down", { status: 503 }),
      async () => { throw new TypeError("fetch failed"); },
      async () => new Response("<html>bad</html>", { status: 200 }), async () => Response.json({ not: "jwks" }),
    ]) await expect503(remote(ans).v.verify(await sign(issuer)));
    const ok = remote(async () => Response.json({ keys: [publicJwk] })).v;
    await expect(ok.verify(await sign(issuer))).resolves.toEqual({ ...principal, expiresAt: expect.any(Number) });
    for (const tok of [await sign(impostor), await sign({ ...impostor, kid: "unknown-key" }), await sign(hs256), "not.a.jwt"]) {
      await refused(ok.verify(tok));
    }
    expect(mapError(new Unauthenticated())).toEqual({
      status: 401, body: { error: { code: "Unauthorized", message: "Invalid or missing access token", details: {} } },
    });
    expect(mapError(new Unauthenticated("Session has ended")).body.error)
      .toMatchObject({ code: "Unauthorized", message: "Session has ended" });
  });
});
