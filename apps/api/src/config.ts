import { z } from "zod";
import {
  formatEnvIssues, IMAGE_ENVIRONMENTS, jwtEnvSchema, parseImageConfig, parseOutreachTenants, parsePlanEnv, parseStripeEnv,
  isCurvePoint, resendWebhookSecretSchema, secureUrlProblem, sessionCheckEnvSchema, trimTrailingSlashes, twilioAccountSidSchema,
  twilioAuthTokenSchema, type ImageConfig, type SessionCheckConfig,
} from "@zs/core";
import { IMAGE_ADAPTERS, IMAGE_PRESETS, signInLimiterSecretSchema, webPushPublicKeySchema, type ImagePreset } from "@zs/contracts";
import { assertLocalDatabaseUrl } from "@zs/db";
import { trustedProxyList, type ClientIpConfig } from "./public/client-ip.js";
import { parseGoogleEnv } from "./calendar/google-env.js";
import { parseConnectionsApiEnv } from "./connections/api-env.js";
import { parseSignUpApiEnv } from "./sign-up/api-env.js";
import { int, LOOPBACK, pgHostOf } from "./env-schema.js";

export { jwtSecretSchema, PLACEHOLDER_JWT_SECRET } from "@zs/core";
export { assertLocalDatabaseUrl, assertLocalPool, describeDatabase, type LocalDatabaseTarget } from "@zs/db";
export { parseGoogleEnv, type GoogleEnv } from "./calendar/google-env.js";
export { parseConnectionsApiEnv, type ConnectionsApiEnv } from "./connections/api-env.js";

type EnvMap = Readonly<Record<string, string | undefined>>;
type SecretPair = { readonly current: string; readonly previous?: string };
export interface ImageEnv {
  readonly config: ImageConfig; readonly apiKey: string | undefined;
  readonly vendorCostMicros: Readonly<Record<ImagePreset, number>> | undefined;
}

export const PLACEHOLDER_BOOKING_KEY_SECRET = "replace-with-a-booking-key-secret-of-32-or-more-chars";
export const PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET = "replace-with-an-unsubscribe-token-secret-of-32-or-more-chars";
export const PLACEHOLDER_ACTIVEPIECES_KEY_SECRET = "replace-with-an-activepieces-key-secret-of-32-or-more-chars";
export const signingSecretSchema = (what: string, placeholder: string) => z.string()
  .min(32, `${what} secrets must be at least 32 characters`)
  .refine((v) => v !== placeholder, `${what} secret is still the .env.example placeholder`);
export const bookingKeySecretSchema = signingSecretSchema("booking key", PLACEHOLDER_BOOKING_KEY_SECRET);
export const publicBaseUrlSchema = z.url({ protocol: /^https?$/ });
export const activepiecesKeySecretSchema = signingSecretSchema("Activepieces key", PLACEHOLDER_ACTIVEPIECES_KEY_SECRET);
export const activepiecesLoopbackSchema = z.enum(["on", "off"]).default("off");
const unsubscribeTokenSecretSchema = signingSecretSchema("unsubscribe token", PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET);
export const CLIENT_IP_HEADERS = ["x-vercel-forwarded-for", "x-real-ip", "cf-connecting-ip", "fly-client-ip"] as const;

const rateLimit = int(1, 1_000_000).optional();
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const failEnv: (message: string) => never = (message) => { throw new Error(`Invalid environment: ${message}`); };
const csvList = (v: string | undefined) => (v ?? "").split(",").map((e) => e.trim()).filter(Boolean);
const definedOnly = (obj: Record<string, number | undefined>): Record<string, number> =>
  Object.fromEntries(Object.entries(obj).filter((e): e is [string, number] => e[1] !== undefined));
const isLoopbackUrl = (url: string) => { try { assertLocalDatabaseUrl(url); return true; } catch { return false; } };
const pair = (
  cur: string | undefined, prev: string | undefined, name: string,
  prevName = name.replace(/_SECRET$/, "_PREVIOUS_SECRET"),
): SecretPair | null =>
  cur === undefined ? (prev === undefined ? null : failEnv(`${prevName} needs ${name}`))
    : prev === undefined ? { current: cur } : { current: cur, previous: prev };
const requireSet = (value: unknown, msg: string) => { if (value === undefined) failEnv(msg); };
const keyHex = (...vals: (string | undefined)[]) =>
  vals.flatMap((s) => (s === undefined ? [] : [Buffer.from(s.replace(/^whsec_/, ""), "base64").toString("hex")]));

const envSchema = z.object({
  DATABASE_URL: z.string().min(1), ALLOWED_ORIGINS: z.string().default(""), PORT: int(1, 65535).default(8787),
  PUBLIC_BOOKING_KEY_SECRET: bookingKeySecretSchema.optional(),
  PUBLIC_BOOKING_KEY_PREVIOUS_SECRET: bookingKeySecretSchema.optional(),
  PUBLIC_BASE_URL: publicBaseUrlSchema.optional(), PUBLIC_CLIENT_IP_HEADER: z.enum(CLIENT_IP_HEADERS).optional(),
  PUBLIC_TRUSTED_PROXIES: z.string().optional(),
  PUBLIC_RATE_ADDRESS_WRITES: rateLimit, PUBLIC_RATE_ADDRESS_READS: rateLimit, PUBLIC_RATE_TENANT_WRITES: rateLimit,
  PUBLIC_RATE_LIMIT_STORE: z.enum(["postgres", "memory"]).default("postgres"),
  SIGN_IN_LIMITER_SECRET: signInLimiterSecretSchema.optional(),
  SIGN_IN_LIMITER_PREVIOUS_SECRET: signInLimiterSecretSchema.optional(),
  UNSUBSCRIBE_TOKEN_SECRET: unsubscribeTokenSecretSchema.optional(),
  UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET: unsubscribeTokenSecretSchema.optional(),
  RESEND_WEBHOOK_SECRET: resendWebhookSecretSchema.optional(),
  RESEND_WEBHOOK_PREVIOUS_SECRET: resendWebhookSecretSchema.optional(),
  INBOUND_EMAIL_DOMAIN: z.string().trim().toLowerCase().max(253).regex(DOMAIN_RE, "Expected a domain name").optional(),
  RESEND_INBOUND_WEBHOOK_SECRET: resendWebhookSecretSchema.optional(),
  RESEND_INBOUND_WEBHOOK_PREVIOUS_SECRET: resendWebhookSecretSchema.optional(),
  TWILIO_AUTH_TOKEN: twilioAuthTokenSchema.optional(), TWILIO_PREVIOUS_AUTH_TOKEN: twilioAuthTokenSchema.optional(),
  TWILIO_ACCOUNT_SID: twilioAccountSidSchema.optional(), TWILIO_WEBHOOK_BASE_URL: z.string().optional(),
  TWILIO_KEYWORD_REPLIES: z.enum(["provider", "app"]).default("provider"),
  ACTIVEPIECES_KEY_SECRET: activepiecesKeySecretSchema.optional(),
  ACTIVEPIECES_KEY_PREVIOUS_SECRET: activepiecesKeySecretSchema.optional(),
  ACTIVEPIECES_ALLOW_LOOPBACK: activepiecesLoopbackSchema,
  DATABASE_CA_CERT: z.string().includes("BEGIN CERTIFICATE").optional(),
  DATABASE_POOL_MAX: int(1, 50).default(10), DATABASE_CONNECT_TIMEOUT_MS: int(100, 60_000).default(5000),
  REQUEST_TIMEOUT_MS: int(100, 60_000).default(10_000),
  WEB_PUSH_PUBLIC_KEY: webPushPublicKeySchema.refine(isCurvePoint, "Not a point of the P-256 curve").optional(),
  SITES_STORE: z.enum(["r2", "memory"]).optional(), SITE_COMPILER: z.enum(["plain"]).default("plain"),
  R2_ENDPOINT: z.url({ protocol: /^https$/ }).optional(), R2_BUCKET: z.string().min(3).max(63).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(), R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  DOCUMENT_INTAKE_WORKER_TOKEN: z.string().trim().min(32, "must be at least 32 characters")
    .regex(/^[\x21-\x7E]+$/, "must be printable ASCII with no whitespace").optional(),
}).superRefine((env, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  const host = pgHostOf(env.DATABASE_URL);
  if (host === null) return issue("DATABASE_URL", "is not a valid connection string");
  const loopback = LOOPBACK.has(host);
  if (env.SITES_STORE === "memory" && !loopback)
    issue("SITES_STORE", "memory is for local runs: it needs a loopback DATABASE_URL");
  if (env.SITES_STORE === "r2")
    for (const name of ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const)
      if (env[name] === undefined) issue(name, "is required when SITES_STORE=r2");
  if (env.DOCUMENT_INTAKE_WORKER_TOKEN !== undefined && env.SITES_STORE === undefined)
    issue("DOCUMENT_INTAKE_WORKER_TOKEN", "needs SITES_STORE (the PDFs live in the site store)");
  if (!loopback && env.DATABASE_CA_CERT === undefined)
    issue("DATABASE_CA_CERT", "is required when DATABASE_URL is not a loopback host (127.0.0.1, ::1, localhost)");
  if ((!loopback || env.DATABASE_CA_CERT !== undefined) && env.DATABASE_URL.includes("?"))
    issue("DATABASE_URL", "must not carry a query string when it is not a loopback host or DATABASE_CA_CERT is set");
  if (env.PUBLIC_RATE_LIMIT_STORE === "memory" && !loopback)
    issue("PUBLIC_RATE_LIMIT_STORE", "memory needs a loopback DATABASE_URL; hosted deploys count in Postgres");
});
type ParsedEnv = z.infer<typeof envSchema>;

export function assertLoopbackOnly(name: string, databaseUrl: string): void {
  if (!isLoopbackUrl(databaseUrl)) failEnv(`${name}=on needs a loopback database URL`);
}
export function parseShopifyAppHandle(env: EnvMap): string | null {
  const value = env.SHOPIFY_BILLING_APP_HANDLE;
  if (value === undefined) return null;
  return /^[a-z0-9][a-z0-9-]{0,99}$/.test(value) ? value
    : failEnv("SHOPIFY_BILLING_APP_HANDLE is the app handle (lowercase letters, digits, dashes)");
}
export const localStubIssues = (config: SessionCheckConfig, databaseUrl: string): z.core.$ZodIssue[] =>
  config.method === "local-stub" && !isLoopbackUrl(databaseUrl)
    ? [{ code: "custom", path: ["SESSION_CHECK"], message: "SESSION_CHECK=local-stub needs a loopback DATABASE_URL", input: undefined }]
    : [];

const IMAGE_KEYS = { kie: "KIE_API_KEY", fal: "FAL_API_KEY" } as const;
const perPresetSchema = (min: number) => z.strictObject(Object.fromEntries(
  IMAGE_PRESETS.map((p) => [p, z.number().int().min(min).max(Number.MAX_SAFE_INTEGER)]),
)) as unknown as z.ZodType<Record<ImagePreset, number>>;
const imageEnvSchema = z.object({
  IMAGE_ADAPTER: z.enum(IMAGE_ADAPTERS), IMAGE_ENVIRONMENT: z.enum(IMAGE_ENVIRONMENTS).default("production"),
  IMAGE_CURRENCY: z.string().regex(/^[a-z]{3}$/).optional(), IMAGE_PRICES_MINOR: z.string().optional(),
  IMAGE_VENDOR_COST_MICROS: z.string().optional(), KIE_API_KEY: z.string().min(1).optional(), FAL_API_KEY: z.string().min(1).optional(),
});

function jsonVar<T>(name: string, value: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (value === undefined) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { failEnv(`${name} is not JSON`); }
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : failEnv(`${name} needs one whole number for each of ${IMAGE_PRESETS.join(", ")}`);
}

/** IM-6, IM-20, IM-21: parse image adapter, prices, vendor costs, and key (fail-closed on missing fields). */
export function parseImageEnv(env: EnvMap, databaseUrl = env.DATABASE_URL): ImageEnv | null {
  if (env.IMAGE_ADAPTER === undefined) {
    const stray = ["IMAGE_ENVIRONMENT", "IMAGE_CURRENCY", "IMAGE_PRICES_MINOR", "IMAGE_VENDOR_COST_MICROS"]
      .filter((n) => env[n] !== undefined);
    return stray.length > 0 ? failEnv(`${stray.join(", ")} needs IMAGE_ADAPTER`) : null;
  }
  const parsed = imageEnvSchema.safeParse(env);
  if (!parsed.success) throw new Error(formatEnvIssues(parsed.error.issues));
  const d = parsed.data;
  const prices = jsonVar("IMAGE_PRICES_MINOR", d.IMAGE_PRICES_MINOR, perPresetSchema(1));
  const vendorCostMicros = jsonVar("IMAGE_VENDOR_COST_MICROS", d.IMAGE_VENDOR_COST_MICROS, perPresetSchema(0));
  let config: ImageConfig;
  try {
    config = parseImageConfig({
      environment: d.IMAGE_ENVIRONMENT, adapter: d.IMAGE_ADAPTER,
      ...(d.IMAGE_CURRENCY === undefined ? {} : { currency: d.IMAGE_CURRENCY }), ...(prices === undefined ? {} : { prices }),
    });
  } catch (error) { failEnv((error as Error).message); }
  if (config.adapter === "higgsfield" || config.adapter === "comfyui") failEnv(`the ${config.adapter} image adapter is not built`);
  if (config.adapter === "fake" && !isLoopbackUrl(databaseUrl ?? "")) failEnv("IMAGE_ADAPTER=fake needs a loopback database URL");
  const keyName = config.adapter === "kie" || config.adapter === "fal" ? IMAGE_KEYS[config.adapter] : undefined;
  const apiKey = keyName === undefined ? undefined : d[keyName];
  if (keyName !== undefined) {
    requireSet(apiKey, `IMAGE_ADAPTER=${config.adapter} needs ${keyName}`);
    requireSet(vendorCostMicros, `IMAGE_ADAPTER=${config.adapter} needs IMAGE_VENDOR_COST_MICROS`);
  }
  return { config, apiKey, vendorCostMicros };
}

function parseClientIp(d: ParsedEnv): ClientIpConfig {
  const proxies = csvList(d.PUBLIC_TRUSTED_PROXIES);
  if (d.PUBLIC_CLIENT_IP_HEADER !== undefined && proxies.length > 0)
    failEnv("set PUBLIC_CLIENT_IP_HEADER or PUBLIC_TRUSTED_PROXIES, not both");
  try { trustedProxyList(proxies); } catch (error) { failEnv(`PUBLIC_TRUSTED_PROXIES: ${(error as Error).message}`); }
  if (d.PUBLIC_CLIENT_IP_HEADER !== undefined) return { header: d.PUBLIC_CLIENT_IP_HEADER };
  return proxies.length > 0 ? { trustedProxies: proxies } : {};
}

function parseResendInbound(d: ParsedEnv) {
  const secrets = pair(d.RESEND_INBOUND_WEBHOOK_SECRET, d.RESEND_INBOUND_WEBHOOK_PREVIOUS_SECRET, "RESEND_INBOUND_WEBHOOK_SECRET");
  if (!secrets) return null;
  requireSet(d.INBOUND_EMAIL_DOMAIN, "RESEND_INBOUND_WEBHOOK_SECRET needs INBOUND_EMAIL_DOMAIN");
  // Compare decoded signing bytes (ignoring whsec_ prefix/padding) so bounce and inbound keys cannot collide.
  const bounce = new Set(keyHex(d.RESEND_WEBHOOK_SECRET, d.RESEND_WEBHOOK_PREVIOUS_SECRET));
  if (keyHex(secrets.current, secrets.previous).some((k) => bounce.has(k)))
    failEnv("RESEND_INBOUND_WEBHOOK_SECRET and _PREVIOUS_SECRET must differ from the RESEND_WEBHOOK secrets");
  return { domain: d.INBOUND_EMAIL_DOMAIN!, secrets };
}

function parseTwilio(d: ParsedEnv) {
  const tokens = pair(d.TWILIO_AUTH_TOKEN, d.TWILIO_PREVIOUS_AUTH_TOKEN, "TWILIO_AUTH_TOKEN", "TWILIO_PREVIOUS_AUTH_TOKEN");
  if (!tokens) return null;
  requireSet(d.TWILIO_ACCOUNT_SID, "TWILIO_AUTH_TOKEN needs TWILIO_ACCOUNT_SID");
  requireSet(d.TWILIO_WEBHOOK_BASE_URL, "TWILIO_AUTH_TOKEN needs TWILIO_WEBHOOK_BASE_URL");
  const problem = secureUrlProblem("TWILIO_WEBHOOK_BASE_URL", d.TWILIO_WEBHOOK_BASE_URL!);
  if (problem) failEnv(problem);
  const url = URL.parse(d.TWILIO_WEBHOOK_BASE_URL!);
  if (url && (url.search || url.hash)) failEnv("TWILIO_WEBHOOK_BASE_URL must not carry a query or fragment");
  return {
    tokens, accountSid: d.TWILIO_ACCOUNT_SID!,
    webhookBaseUrl: trimTrailingSlashes(d.TWILIO_WEBHOOK_BASE_URL!), keywordReplies: d.TWILIO_KEYWORD_REPLIES,
  };
}

/** Parse an explicit environment object; never reads process.env. */
export function parseServerEnv(env: EnvMap) {
  if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== "0")
    failEnv("TRUST_PROXY was replaced by PUBLIC_CLIENT_IP_HEADER or PUBLIC_TRUSTED_PROXIES");
  const [parsed, jwt, sessionCheck] = [envSchema.safeParse(env), jwtEnvSchema.safeParse(env), sessionCheckEnvSchema.safeParse(env)];
  const issues = [...(parsed.error?.issues ?? []), ...(jwt.error?.issues ?? []), ...(sessionCheck.error?.issues ?? [])];
  if (sessionCheck.success && env.DATABASE_URL) issues.push(...localStubIssues(sessionCheck.data, env.DATABASE_URL));
  if (!parsed.success || !jwt.success || !sessionCheck.success || issues.length > 0) throw new Error(formatEnvIssues(issues));
  const d = parsed.data, images = parseImageEnv(env), [stripe, plans] = [parseStripeEnv(env), parsePlanEnv(env)];
  if (images !== null) requireSet(d.SITES_STORE, "IMAGE_ADAPTER needs SITES_STORE (images live in the site store)");
  if (plans !== null && stripe === null) failEnv("STRIPE_PLAN_PRICES needs the STRIPE_ top-up variables (stripe.md S-9)");
  const secret = (cur: keyof ParsedEnv, prev: keyof ParsedEnv) => pair(d[cur] as string | undefined, d[prev] as string | undefined, cur);
  const [bookingKeys, unsubKeys, signInKeys, resendKeys, apKeys] = [
    secret("PUBLIC_BOOKING_KEY_SECRET", "PUBLIC_BOOKING_KEY_PREVIOUS_SECRET"),
    secret("UNSUBSCRIBE_TOKEN_SECRET", "UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET"),
    secret("SIGN_IN_LIMITER_SECRET", "SIGN_IN_LIMITER_PREVIOUS_SECRET"),
    secret("RESEND_WEBHOOK_SECRET", "RESEND_WEBHOOK_PREVIOUS_SECRET"),
    secret("ACTIVEPIECES_KEY_SECRET", "ACTIVEPIECES_KEY_PREVIOUS_SECRET"),
  ];
  if (signInKeys && signInKeys.previous === signInKeys.current)
    failEnv("SIGN_IN_LIMITER_PREVIOUS_SECRET must differ from SIGN_IN_LIMITER_SECRET");
  const allowLoopback = d.ACTIVEPIECES_ALLOW_LOOPBACK === "on";
  if (allowLoopback && !apKeys) failEnv("ACTIVEPIECES_ALLOW_LOOPBACK needs ACTIVEPIECES_KEY_SECRET");
  if (allowLoopback && apKeys) assertLoopbackOnly("ACTIVEPIECES_ALLOW_LOOPBACK", d.DATABASE_URL);
  let tenants: string[];
  try { tenants = parseOutreachTenants(env.OUTREACH_TENANTS); }
  catch { failEnv("OUTREACH_TENANTS must hold comma-separated tenant UUIDs"); }
  const signUp = parseSignUpApiEnv(env);
  if (signUp !== null && signInKeys === null) failEnv("SIGN_UP_WORKER_URL needs SIGN_IN_LIMITER_SECRET");
  if (signUp !== null && [signInKeys?.current, signInKeys?.previous].includes(signUp.internalSecret))
    failEnv("SIGN_UP_INTERNAL_SECRET must differ from the SIGN_IN_LIMITER secrets");
  const auth = sessionCheck.data.method === "supabase" ? sessionCheck.data : null;
  if (signUp !== null && auth === null) failEnv("SIGN_UP_WORKER_URL needs SESSION_CHECK=supabase");
  const clientIp = bookingKeys || unsubKeys ? parseClientIp(d) : {};
  const baseLimits = definedOnly({ addressWrites: d.PUBLIC_RATE_ADDRESS_WRITES, addressReads: d.PUBLIC_RATE_ADDRESS_READS });
  return {
    databaseUrl: d.DATABASE_URL, jwt: jwt.data, sessionCheck: sessionCheck.data, allowedOrigins: csvList(d.ALLOWED_ORIGINS),
    port: d.PORT, databaseCaCert: d.DATABASE_CA_CERT, databasePoolMax: d.DATABASE_POOL_MAX,
    connectTimeoutMs: d.DATABASE_CONNECT_TIMEOUT_MS, requestTimeoutMs: d.REQUEST_TIMEOUT_MS, rateLimitStore: d.PUBLIC_RATE_LIMIT_STORE,
    publicIntake: bookingKeys && {
      keySecrets: bookingKeys, publicBaseUrl: trimTrailingSlashes(d.PUBLIC_BASE_URL ?? `http://localhost:${d.PORT}`), clientIp,
      limitOverrides: { ...baseLimits, ...(d.PUBLIC_RATE_TENANT_WRITES === undefined ? {} : { tenantWrites: d.PUBLIC_RATE_TENANT_WRITES }) },
    },
    sites: d.SITES_STORE === undefined ? null : {
      store: d.SITES_STORE === "memory" ? { kind: "memory" as const } : {
        kind: "r2" as const, endpoint: d.R2_ENDPOINT!, bucket: d.R2_BUCKET!,
        accessKeyId: d.R2_ACCESS_KEY_ID!, secretAccessKey: d.R2_SECRET_ACCESS_KEY!,
      },
      compiler: d.SITE_COMPILER,
    },
    unsubscribe: unsubKeys && { tokenSecrets: unsubKeys, clientIp, limitOverrides: baseLimits },
    signInLimiterSecrets: signInKeys,
    signUp: signUp && signInKeys && auth && {
      ...signUp, dashboardSecrets: signInKeys, auth: { supabaseUrl: auth.supabaseUrl, anonKey: auth.anonKey },
    },
    resendWebhook: resendKeys && { secrets: resendKeys },
    resendInboundWebhook: parseResendInbound(d), stripe, plans, shopifyAppHandle: parseShopifyAppHandle(env),
    google: parseGoogleEnv(env), connections: parseConnectionsApiEnv(env), twilioWebhook: parseTwilio(d),
    activepieces: apKeys && { keySecrets: apKeys, allowLoopback }, images,
    outreach: tenants.length === 0 ? null : { tenants },
    alerts: d.WEB_PUSH_PUBLIC_KEY === undefined ? null : { publicKey: d.WEB_PUSH_PUBLIC_KEY },
    documentIntake: d.DOCUMENT_INTAKE_WORKER_TOKEN === undefined ? null : { workerToken: d.DOCUMENT_INTAKE_WORKER_TOKEN },
  };
}
export type ServerEnv = Readonly<ReturnType<typeof parseServerEnv>>;
