// Access token verification shared by HTTP API and MCP server. Clock and config are injected.
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { accessTokenClaimsSchema, identityTokenClaimsSchema } from "@zs/contracts";
import { AuthUnavailable, Unauthenticated } from "./errors.js";
import type { Principal } from "./session.js";

export { Unauthenticated };
export interface VerifiedToken extends Principal { readonly sessionId: string; readonly expiresAt: number }
export interface TokenVerifier { verify(token: string): Promise<VerifiedToken> }
/** The same token checks without the tenant claim: who signed in, and nothing they may do (sign-up.md SU-9). */
export interface IdentityVerifier { identify(token: string): Promise<{ readonly userId: string; readonly sessionId: string }> }
export interface SupabaseTokenOptions {
  readonly clock: { now(): Date }; readonly audience?: string; readonly issuer?: string;
  readonly maxLifetimeSeconds?: number; readonly clockSkewSeconds?: number;
}
export const DEFAULT_MAX_TOKEN_LIFETIME_SECONDS = 3600, DEFAULT_CLOCK_SKEW_SECONDS = 60;
const TOKEN_KEY_ERRORS = [joseErrors.JWKSNoMatchingKey, joseErrors.JWKSMultipleMatchingKeys, joseErrors.JOSENotSupported];
const providerFailuresUnavailable = (getKey: JWTVerifyGetKey): JWTVerifyGetKey => async (header, token) => {
  try { return await getKey(header, token); }
  catch (err) {
    if (TOKEN_KEY_ERRORS.some((t) => err instanceof t)) throw err;
    throw new AuthUnavailable("Supabase Auth's signing keys could not be fetched", { cause: err });
  }
};
function createVerifier(key: Uint8Array | JWTVerifyGetKey, algorithms: string[], opts: SupabaseTokenOptions): TokenVerifier & IdentityVerifier {
  const maxLifetime = opts.maxLifetimeSeconds ?? DEFAULT_MAX_TOKEN_LIFETIME_SECONDS;
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime <= 0)
    throw new Error("Maximum token lifetime must be a positive whole number of seconds");
  const skew = opts.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (!Number.isSafeInteger(skew) || skew < 0) throw new Error("Clock skew must be a non-negative whole number of seconds");
  const resolver = typeof key === "function" ? providerFailuresUnavailable(key) : key;
  async function read(token: string): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
      const vo = {
        algorithms, audience: opts.audience ?? "authenticated", currentDate: opts.clock.now(),
        requiredClaims: ["exp", "iat", "sub", "session_id"], ...(opts.issuer === undefined ? {} : { issuer: opts.issuer }),
      };
      payload = (typeof resolver === "function" ? await jwtVerify(token, resolver, vo) : await jwtVerify(token, resolver, vo)).payload;
    } catch (err) { if (err instanceof AuthUnavailable) throw err; throw new Unauthenticated(); }
    if (payload.role !== "authenticated") throw new Unauthenticated("Access token role must be authenticated");
    const now = Math.floor(opts.clock.now().getTime() / 1000);
    if (payload.iat! > now + skew) throw new Unauthenticated("Access token was issued in the future");
    if (payload.exp! - payload.iat! > maxLifetime) throw new Unauthenticated("Access token lifetime is too long");
    return payload;
  }
  return {
    async verify(token) {
      const payload = await read(token), claims = accessTokenClaimsSchema.safeParse(payload);
      if (!claims.success) throw new Unauthenticated("Access token lacks a user, session or tenant claim");
      return { actorId: claims.data.sub, tenantId: claims.data.app_metadata.tenant_id,
        sessionId: claims.data.session_id, expiresAt: payload.exp! };
    },
    async identify(token) {
      const claims = identityTokenClaimsSchema.safeParse(await read(token));
      if (!claims.success) throw new Unauthenticated("Access token lacks a user or session claim");
      return { userId: claims.data.sub, sessionId: claims.data.session_id };
    },
  };
}
export function createHs256Verifier(secret: string, options: SupabaseTokenOptions): TokenVerifier & IdentityVerifier {
  if (secret.length < 32) throw new Error("JWT secret must be at least 32 characters");
  return createVerifier(new TextEncoder().encode(secret), ["HS256"], options);
}
export const createJwksVerifier = (jwks: JWTVerifyGetKey, options: SupabaseTokenOptions): TokenVerifier & IdentityVerifier =>
  createVerifier(jwks, ["ES256", "RS256"], options);
export const JWT_VERIFIERS = ["hs256", "jwks"] as const;
export type JwtVerifierMethod = (typeof JWT_VERIFIERS)[number];
export const PLACEHOLDER_JWT_SECRET = "replace-with-a-local-dev-secret-of-32-or-more-chars";
export const jwtSecretSchema = z.string().min(32, "JWT_SECRET must be at least 32 characters")
  .refine((v) => v !== PLACEHOLDER_JWT_SECRET, "JWT_SECRET is still the .env.example placeholder");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Returns error reason or null: https, or plain http on loopback only. */
export function secureUrlProblem(variable: string, value: string): string | null {
  const url = URL.parse(value);
  if (!url) return `${variable} must be a URL`;
  if (url.username || url.password) return `${variable} must not carry credentials`;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) ? null
    : `${variable} must use https (plain http only on 127.0.0.1, [::1] or localhost)`;
}
const jwksUrlProblem = (v: string) => secureUrlProblem("JWT_JWKS_URL", v);
interface JwtCommon { readonly issuer: string | undefined; readonly maxLifetimeSeconds: number; readonly clockSkewSeconds: number }
export type JwtConfig =
  | (JwtCommon & { readonly method: "hs256"; readonly secret: string })
  | (JwtCommon & { readonly method: "jwks"; readonly jwksUrl: string });
const addIssue = (ctx: z.RefinementCtx, path: string, message: string) =>
  (ctx.addIssue({ code: "custom", path: [path], message }), z.NEVER);
export const jwtEnvSchema = z.object({
  JWT_VERIFIER: z.enum(JWT_VERIFIERS, { error: "JWT_VERIFIER must be hs256 or jwks" }),
  JWT_SECRET: z.string().optional(), JWT_JWKS_URL: z.string().optional(), JWT_ISSUER: z.string().min(1).optional(),
  JWT_MAX_TTL_SECONDS: z.coerce.number().int().min(60).max(30 * 24 * 3600).default(DEFAULT_MAX_TOKEN_LIFETIME_SECONDS),
  JWT_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).max(300).default(DEFAULT_CLOCK_SKEW_SECONDS),
}).transform((env, ctx): JwtConfig => {
  const common = { issuer: env.JWT_ISSUER, maxLifetimeSeconds: env.JWT_MAX_TTL_SECONDS, clockSkewSeconds: env.JWT_CLOCK_SKEW_SECONDS };
  if (env.JWT_VERIFIER === "hs256") {
    if (env.JWT_SECRET === undefined) return addIssue(ctx, "JWT_SECRET", "JWT_SECRET is required when JWT_VERIFIER=hs256");
    const s = jwtSecretSchema.safeParse(env.JWT_SECRET);
    if (!s.success) {
      for (const i of s.error.issues) ctx.addIssue({ code: "custom", path: ["JWT_SECRET"], message: i.message });
      return z.NEVER;
    }
    return { ...common, method: "hs256", secret: s.data };
  }
  if (env.JWT_JWKS_URL === undefined) return addIssue(ctx, "JWT_JWKS_URL", "JWT_JWKS_URL is required when JWT_VERIFIER=jwks");
  const problem = jwksUrlProblem(env.JWT_JWKS_URL);
  return problem ? addIssue(ctx, "JWT_JWKS_URL", problem) : { ...common, method: "jwks", jwksUrl: env.JWT_JWKS_URL };
});
export const formatEnvIssues = (issues: readonly { path: readonly PropertyKey[]; message: string }[]) =>
  `Invalid environment: ${issues.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("; ")}`;
export function parseJwtEnv(env: Readonly<Record<string, string | undefined>>): JwtConfig {
  const parsed = jwtEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(formatEnvIssues(parsed.error.issues));
  return parsed.data;
}
export function createVerifierFromConfig(config: JwtConfig, clock: { now(): Date }): TokenVerifier & IdentityVerifier {
  const options: SupabaseTokenOptions = { clock, maxLifetimeSeconds: config.maxLifetimeSeconds,
    clockSkewSeconds: config.clockSkewSeconds, ...(config.issuer === undefined ? {} : { issuer: config.issuer }) };
  if (config.method === "hs256") return createHs256Verifier(config.secret, options);
  const problem = jwksUrlProblem(config.jwksUrl);
  if (problem) throw new Error(problem);
  return createJwksVerifier(createRemoteJWKSet(new URL(config.jwksUrl)), options);
}
