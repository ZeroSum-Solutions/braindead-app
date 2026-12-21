import { describe, expect, it } from "vitest";
import { parseImageRunnerEnv } from "../src/images/config.js";
import {
  parseImageEnv, parseServerEnv, PLACEHOLDER_BOOKING_KEY_SECRET, PLACEHOLDER_JWT_SECRET, PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET,
} from "../src/config.js";
import { BASE_ENV, checkBadEnv, LOCAL_URL, omit } from "./api-test-kit.js";
import {
  INBOUND_EMAIL_DOMAIN, KEY_SECRET, PREVIOUS_KEY_SECRET, PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET,
  PREVIOUS_RESEND_WEBHOOK_SECRET, PREVIOUS_TWILIO_AUTH_TOKEN, PREVIOUS_UNSUBSCRIBE_SECRET,
  RESEND_INBOUND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET, SECRET, TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL, UNSUBSCRIBE_SECRET,} from "./helpers.js";
const LOCAL = { DATABASE_URL: LOCAL_URL, SESSION_CHECK: "local-stub" };
const JWKS_URL = "https://abcd.supabase.co/auth/v1/.well-known/jwks.json";
const REMOTE = { ...BASE_ENV, SESSION_CHECK: "supabase", SUPABASE_URL: "https://abcd.supabase.co", SUPABASE_ANON_KEY: "anon" };
const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const HOSTED = "postgres://zs_runtime.ref:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres";

describe("parseServerEnv & image config", () => {
  it("validates JWT hs256/jwks defaults, options, and error cases", () => {
    expect(parseServerEnv(BASE_ENV)).toMatchObject({
      jwt: { method: "hs256", secret: SECRET, maxLifetimeSeconds: 3600, clockSkewSeconds: 60, issuer: undefined }, port: 8787,});
    expect(parseServerEnv({ ...LOCAL, JWT_VERIFIER: "jwks", JWT_JWKS_URL: JWKS_URL }).jwt).toEqual({
      method: "jwks", jwksUrl: JWKS_URL, issuer: undefined, maxLifetimeSeconds: 3600, clockSkewSeconds: 60,});
    expect(parseServerEnv({ ...LOCAL, JWT_VERIFIER: "jwks", JWT_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json" }).jwt)
      .toMatchObject({ method: "jwks" });
    expect(parseServerEnv({ ...BASE_ENV, JWT_CLOCK_SKEW_SECONDS: "0" }).jwt).toMatchObject({ clockSkewSeconds: 0 });
    expect(parseServerEnv({ ...BASE_ENV, JWT_MAX_TTL_SECONDS: "604800", JWT_ISSUER: "https://example.supabase.co/auth/v1" }).jwt)
      .toMatchObject({ maxLifetimeSeconds: 604800, issuer: "https://example.supabase.co/auth/v1" });
    checkBadEnv(parseServerEnv, BASE_ENV, [[{ JWT_VERIFIER: undefined }, /JWT_VERIFIER must be hs256 or jwks/],
      ...["", "HS256", "es256", "auto"].map((v) => [{ JWT_VERIFIER: v }, /JWT_VERIFIER/] as const),
      [{ DATABASE_URL: undefined, JWT_SECRET: undefined, SESSION_CHECK: undefined },
        /DATABASE_URL.*JWT_SECRET is required.*SESSION_CHECK/],
      [{ JWT_SECRET: undefined }, /JWT_SECRET is required when JWT_VERIFIER=hs256/],
      [{ JWT_SECRET: "too-short" }, /at least 32 characters/], [{ JWT_SECRET: PLACEHOLDER_JWT_SECRET }, /placeholder/],
      [{ JWT_VERIFIER: "jwks", JWT_SECRET: undefined }, /JWT_JWKS_URL is required when JWT_VERIFIER=jwks/],
      [{ JWT_VERIFIER: "jwks", JWT_JWKS_URL: JWKS_URL.replace("https:", "http:") }, /must use https/],
      ...["-1", "301", "abc"].map((v) => [{ JWT_CLOCK_SKEW_SECONDS: v }, /JWT_CLOCK_SKEW_SECONDS/] as const),
      ...["0", "abc", String(31 * 24 * 3600)].map((v) => [{ JWT_MAX_TTL_SECONDS: v }, /JWT_MAX_TTL_SECONDS/] as const),]);
  });

  it("validates public booking, sign-in limiter, unsubscribe, and client IP", () => {
    expect([parseServerEnv(BASE_ENV).publicIntake, parseServerEnv(BASE_ENV).signInLimiterSecrets, parseServerEnv(BASE_ENV).unsubscribe])
      .toEqual([null, null, null]);
    expect(parseServerEnv({ ...BASE_ENV, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PORT: "8798" }).publicIntake).toEqual({
      keySecrets: { current: KEY_SECRET }, publicBaseUrl: "http://localhost:8798", clientIp: {}, limitOverrides: {},
    });
    expect(parseServerEnv({
      ...BASE_ENV, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_BOOKING_KEY_PREVIOUS_SECRET: PREVIOUS_KEY_SECRET,
      PUBLIC_BASE_URL: "https://book.example.com/", PUBLIC_CLIENT_IP_HEADER: "x-vercel-forwarded-for", PUBLIC_RATE_ADDRESS_WRITES: "5",
    }).publicIntake).toEqual({
      keySecrets: { current: KEY_SECRET, previous: PREVIOUS_KEY_SECRET },
      publicBaseUrl: "https://book.example.com", clientIp: { header: "x-vercel-forwarded-for" }, limitOverrides: { addressWrites: 5 },
    });
    expect(parseServerEnv({ ...BASE_ENV, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, TRUST_PROXY: "0" }).publicIntake?.clientIp).toEqual({});
    expect(parseServerEnv({
      ...BASE_ENV, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_TRUSTED_PROXIES: "10.0.0.0/8, fd00::/8,192.0.2.1",
    }).publicIntake?.clientIp).toEqual({ trustedProxies: ["10.0.0.0/8", "fd00::/8", "192.0.2.1"] });
    expect(parseServerEnv({ ...BASE_ENV, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET }).unsubscribe).toBeNull();
    expect(parseServerEnv({ ...BASE_ENV, UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET }).publicIntake).toBeNull();
    expect(parseServerEnv({
      ...BASE_ENV, UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET, UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET: PREVIOUS_UNSUBSCRIBE_SECRET,
      PUBLIC_CLIENT_IP_HEADER: "x-vercel-forwarded-for", PUBLIC_RATE_ADDRESS_READS: "50", PUBLIC_RATE_TENANT_WRITES: "9",
    }).unsubscribe).toEqual({
      tokenSecrets: { current: UNSUBSCRIBE_SECRET, previous: PREVIOUS_UNSUBSCRIBE_SECRET },
      clientIp: { header: "x-vercel-forwarded-for" }, limitOverrides: { addressReads: 50 },});
    const [si, siOld] = [["sign", "in", "limiter", "s".repeat(32)].join("-"), ["sign", "in", "limiter", "o".repeat(32)].join("-")];
    expect(parseServerEnv({ ...BASE_ENV, SIGN_IN_LIMITER_SECRET: `  ${si}\n` }).signInLimiterSecrets).toEqual({ current: si });
    expect(parseServerEnv({ ...BASE_ENV, SIGN_IN_LIMITER_SECRET: si, SIGN_IN_LIMITER_PREVIOUS_SECRET: siOld }).signInLimiterSecrets)
      .toEqual({ current: si, previous: siOld });
    checkBadEnv(parseServerEnv, BASE_ENV, [
      [{ PUBLIC_BOOKING_KEY_PREVIOUS_SECRET: PREVIOUS_KEY_SECRET }, /needs PUBLIC_BOOKING_KEY_SECRET/],
      [{ PUBLIC_BOOKING_KEY_SECRET: "short" }, /PUBLIC_BOOKING_KEY_SECRET/],
      [{ PUBLIC_BOOKING_KEY_SECRET: PLACEHOLDER_BOOKING_KEY_SECRET }, /PUBLIC_BOOKING_KEY_SECRET/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_BASE_URL: "javascript:alert(1)" }, /PUBLIC_BASE_URL/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_CLIENT_IP_HEADER: "x-forwarded-for" }, /PUBLIC_CLIENT_IP_HEADER/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_TRUSTED_PROXIES: "10.0.0.0/33" }, /PUBLIC_TRUSTED_PROXIES/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_TRUSTED_PROXIES: "proxy.internal" }, /PUBLIC_TRUSTED_PROXIES/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_CLIENT_IP_HEADER: "x-real-ip", PUBLIC_TRUSTED_PROXIES: "10.0.0.0/8" }, /not both/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, TRUST_PROXY: "1" }, /TRUST_PROXY was replaced/],
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, TRUST_PROXY: "yes" }, /TRUST_PROXY was replaced/],
      [{ SIGN_IN_LIMITER_SECRET: "short" }, /SIGN_IN_LIMITER_SECRET/],
      [{ SIGN_IN_LIMITER_SECRET: `${si} ${si}` }, /SIGN_IN_LIMITER_SECRET/],
      [{ SIGN_IN_LIMITER_SECRET: ` ${"x".repeat(20)} ` }, /SIGN_IN_LIMITER_SECRET/],
      [{ SIGN_IN_LIMITER_PREVIOUS_SECRET: siOld }, /needs SIGN_IN_LIMITER_SECRET/],
      [{ SIGN_IN_LIMITER_SECRET: si, SIGN_IN_LIMITER_PREVIOUS_SECRET: si }, /must differ/],
      [{ SIGN_IN_LIMITER_SECRET: si, SIGN_IN_LIMITER_PREVIOUS_SECRET: "short" }, /SIGN_IN_LIMITER_PREVIOUS_SECRET/],
      [{ UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET: PREVIOUS_UNSUBSCRIBE_SECRET }, /needs UNSUBSCRIBE_TOKEN_SECRET/],
      [{ UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET, PUBLIC_TRUSTED_PROXIES: "proxy.internal" }, /PUBLIC_TRUSTED_PROXIES/],
      ...["short", PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET].flatMap((s) => [
        [{ UNSUBSCRIBE_TOKEN_SECRET: s }, /UNSUBSCRIBE_TOKEN_SECRET/] as const,
        [{ UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET, UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET: s },
          /UNSUBSCRIBE_TOKEN_PREVIOUS_SECRET/] as const,]),]);
  });

  it("validates Resend bounce/inbound (IE-8/IE-3), Twilio (T-9), session/DB/TLS, sites, intake, and images", () => {
    const shortWh = "whsec_" + Buffer.from("too-short").toString("base64");
    const rw = parseServerEnv({ ...BASE_ENV, RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_PREVIOUS_SECRET: PREVIOUS_RESEND_WEBHOOK_SECRET });
    expect([rw.resendWebhook, rw.publicIntake, rw.unsubscribe]).toEqual([
      { secrets: { current: RESEND_WEBHOOK_SECRET, previous: PREVIOUS_RESEND_WEBHOOK_SECRET } }, null, null,]);
    const inb = parseServerEnv({
      ...BASE_ENV, RESEND_INBOUND_WEBHOOK_SECRET, RESEND_INBOUND_WEBHOOK_PREVIOUS_SECRET: PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET,
      INBOUND_EMAIL_DOMAIN: "Reply.HaldenRowe.Example",});
    expect([inb.resendInboundWebhook, inb.resendWebhook]).toEqual([{
      domain: INBOUND_EMAIL_DOMAIN, secrets: { current: RESEND_INBOUND_WEBHOOK_SECRET, previous: PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET },
    }, null]);
    expect(parseServerEnv({
      ...BASE_ENV, INBOUND_EMAIL_DOMAIN, RESEND_INBOUND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET,}).resendInboundWebhook).not.toBeNull();
    const tw = { ...BASE_ENV, TWILIO_AUTH_TOKEN, TWILIO_ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL: `${TWILIO_WEBHOOK_BASE_URL}/` };
    expect(parseServerEnv(tw).twilioWebhook).toEqual({
      tokens: { current: TWILIO_AUTH_TOKEN }, accountSid: TWILIO_ACCOUNT_SID,
      webhookBaseUrl: TWILIO_WEBHOOK_BASE_URL, keywordReplies: "provider",});
    expect(parseServerEnv({ ...tw, TWILIO_PREVIOUS_AUTH_TOKEN: PREVIOUS_TWILIO_AUTH_TOKEN, TWILIO_KEYWORD_REPLIES: "app" }).twilioWebhook)
      .toMatchObject({ tokens: { current: TWILIO_AUTH_TOKEN, previous: PREVIOUS_TWILIO_AUTH_TOKEN }, keywordReplies: "app" });
    checkBadEnv(parseServerEnv, BASE_ENV, [
      [{ RESEND_WEBHOOK_PREVIOUS_SECRET: PREVIOUS_RESEND_WEBHOOK_SECRET }, /needs RESEND_WEBHOOK_SECRET/],
      ...["", RESEND_WEBHOOK_SECRET.slice(6), "whsec_", "whsec_not base64!", shortWh, `${RESEND_WEBHOOK_SECRET} `].flatMap((s) => [
        [{ RESEND_WEBHOOK_SECRET: s }, /RESEND_WEBHOOK_SECRET/] as const,
        [{ RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_PREVIOUS_SECRET: s }, /RESEND_WEBHOOK_PREVIOUS_SECRET/] as const,]),
      [{ RESEND_WEBHOOK_SECRET: shortWh }, /too short/], [{ RESEND_WEBHOOK_SECRET: "sk_live_x" }, /whsec_/],
      [{ RESEND_INBOUND_WEBHOOK_PREVIOUS_SECRET: PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET }, /needs RESEND_INBOUND_WEBHOOK_SECRET/],
      [{ RESEND_INBOUND_WEBHOOK_SECRET }, /needs INBOUND_EMAIL_DOMAIN/],
      ...[{ RESEND_INBOUND_WEBHOOK_SECRET: RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET },
        { RESEND_INBOUND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_PREVIOUS_SECRET: RESEND_INBOUND_WEBHOOK_SECRET },
        { RESEND_INBOUND_WEBHOOK_SECRET, RESEND_INBOUND_WEBHOOK_PREVIOUS_SECRET: RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET },
        { RESEND_INBOUND_WEBHOOK_SECRET: RESEND_WEBHOOK_SECRET.replace(/=+$/, ""), RESEND_WEBHOOK_SECRET }]
        .map((e) => [{ INBOUND_EMAIL_DOMAIN, ...e }, /must differ from the RESEND_WEBHOOK secrets/] as const),
      ...["", "whsec_", "sk_live_x", `${RESEND_INBOUND_WEBHOOK_SECRET} `]
        .map((s) => [{ RESEND_INBOUND_WEBHOOK_SECRET: s, INBOUND_EMAIL_DOMAIN }, /RESEND_INBOUND_WEBHOOK_SECRET/] as const),
      ...["", "localhost", "reply..example", "https://reply.example", "reply.example/", "a b.example", "user@reply.example"]
        .map((d) => [{ RESEND_INBOUND_WEBHOOK_SECRET, INBOUND_EMAIL_DOMAIN: d }, /INBOUND_EMAIL_DOMAIN/] as const),
      [{ TWILIO_PREVIOUS_AUTH_TOKEN: PREVIOUS_TWILIO_AUTH_TOKEN }, /needs TWILIO_AUTH_TOKEN/],
      [{ TWILIO_AUTH_TOKEN, TWILIO_WEBHOOK_BASE_URL }, /needs TWILIO_ACCOUNT_SID/],
      [{ TWILIO_AUTH_TOKEN, TWILIO_ACCOUNT_SID }, /needs TWILIO_WEBHOOK_BASE_URL/],]);
    expect([parseServerEnv({ ...BASE_ENV, UNSUBSCRIBE_TOKEN_SECRET: UNSUBSCRIBE_SECRET }).resendWebhook,
      parseServerEnv({ ...BASE_ENV, RESEND_WEBHOOK_SECRET, INBOUND_EMAIL_DOMAIN }).resendInboundWebhook,
      parseServerEnv({ ...BASE_ENV, TWILIO_ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL }).twilioWebhook,]).toEqual([null, null, null]);
    checkBadEnv(parseServerEnv, tw, [
      [{ TWILIO_AUTH_TOKEN: "short" }, /TWILIO_AUTH_TOKEN/], [{ TWILIO_AUTH_TOKEN: `${TWILIO_AUTH_TOKEN}z` }, /TWILIO_AUTH_TOKEN/],
      [{ TWILIO_ACCOUNT_SID: "AC1" }, /TWILIO_ACCOUNT_SID/], [{ TWILIO_KEYWORD_REPLIES: "both" }, /TWILIO_KEYWORD_REPLIES/],
      [{ TWILIO_WEBHOOK_BASE_URL: "http://api.example.test" }, /TWILIO_WEBHOOK_BASE_URL/],
      [{ TWILIO_WEBHOOK_BASE_URL: "https://api.example.test/?x=1" }, /TWILIO_WEBHOOK_BASE_URL/],
    ], [TWILIO_AUTH_TOKEN]);
    expect(parseServerEnv(REMOTE).sessionCheck)
      .toEqual({ method: "supabase", supabaseUrl: "https://abcd.supabase.co", anonKey: "anon", cacheSeconds: 5 });
    expect(parseServerEnv({ ...REMOTE, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, DATABASE_URL: HOSTED, DATABASE_CA_CERT: CA }).rateLimitStore)
      .toBe("postgres");
    expect(parseServerEnv({ ...REMOTE, PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_RATE_LIMIT_STORE: "memory" }).rateLimitStore)
      .toBe("memory");
    expect(parseServerEnv({ ...REMOTE, DATABASE_URL: HOSTED, DATABASE_CA_CERT: CA, DATABASE_POOL_MAX: "3" }))
      .toMatchObject({ databaseCaCert: CA, databasePoolMax: 3 });
    for (const url of [LOCAL_URL, "postgres://zs_runtime@localhost:55432/zs_dev",
      "postgres://zs_runtime@[::1]:55432/zs_dev", `${LOCAL_URL}?application_name=dev`])
      expect(parseServerEnv({ ...REMOTE, DATABASE_URL: url })).toMatchObject({ databaseUrl: url, databaseCaCert: undefined });
    checkBadEnv(parseServerEnv, omit(BASE_ENV, "SESSION_CHECK"), [
      [{}, /SESSION_CHECK must be supabase or local-stub/], [{ SESSION_CHECK: "database" }, /SESSION_CHECK/],
      [{ SESSION_CHECK: "supabase" }, /SUPABASE_URL is required.*SUPABASE_ANON_KEY is required/],
      [{ SESSION_CHECK: "supabase", SUPABASE_URL: "http://abcd.supabase.co", SUPABASE_ANON_KEY: "anon" }, /SUPABASE_URL must use https/],
    ]);
    checkBadEnv(parseServerEnv, REMOTE, [
      ...["-1", "31", "abc"].map((v) => [{ SESSION_CACHE_SECONDS: v }, /SESSION_CACHE_SECONDS/] as const),
      ...["postgres://zs_runtime.abcd@aws-0-us-east-1.pooler.supabase.com:5432/postgres", `${LOCAL_URL}?host=db.example.com`]
        .map((u) => [{ SESSION_CHECK: "local-stub", DATABASE_URL: u }, /SESSION_CHECK=local-stub needs a loopback DATABASE_URL/] as const),
      [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, DATABASE_URL: HOSTED, DATABASE_CA_CERT: CA, PUBLIC_RATE_LIMIT_STORE: "memory" },
        /memory needs a loopback DATABASE_URL/],...["", "redis", "Postgres"].map((v) =>
        [{ PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_RATE_LIMIT_STORE: v }, /PUBLIC_RATE_LIMIT_STORE/] as const),
      ...["?sslmode=disable", "?%73slmode=disable", "?%73slmode=no-verify", "?ssl=0", "?application_name=x"]
        .map((q) => [{ DATABASE_URL: HOSTED + q, DATABASE_CA_CERT: CA }, /query string/] as const),
      ...["", "?sslmode=no-verify", "?sslmode=disable", "?ssl=false"]
        .map((q) => [{ DATABASE_URL: HOSTED + q }, /DATABASE_CA_CERT: is required/] as const),
      [{ DATABASE_URL: `${LOCAL_URL}?host=db.example.com` }, /DATABASE_CA_CERT: is required.*DATABASE_URL: must not carry a query string/],
      [{ DATABASE_URL: "postgres:///zs_dev" }, /DATABASE_CA_CERT: is required/],
    ], ["pw@"]);
    const r2 = {
      R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com", R2_BUCKET: "zs-sites", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "s",
    };
    const tok = ["intake", "worker", "t".repeat(32)].join("-");
    expect([parseServerEnv(BASE_ENV).sites, parseServerEnv({ ...BASE_ENV, SITES_STORE: "memory" }).sites]).toEqual([
      null, { store: { kind: "memory" }, compiler: "plain" },]);
    expect(parseServerEnv({ ...BASE_ENV, SITES_STORE: "r2", ...r2 }).sites).toEqual({
      store: { kind: "r2", endpoint: r2.R2_ENDPOINT, bucket: "zs-sites", accessKeyId: "id", secretAccessKey: "s" }, compiler: "plain",});
    expect(parseServerEnv({ ...BASE_ENV, SITES_STORE: "memory", DOCUMENT_INTAKE_WORKER_TOKEN: `${tok}\n` }).documentIntake)
      .toEqual({ workerToken: tok });
    const prices = JSON.stringify({ background_remove: 10, studio_background_swap: 25, upscale_2k: 30 });
    const costs = JSON.stringify({ background_remove: 1_000, studio_background_swap: 2_000, upscale_2k: 3_000 });
    const kie = {
      ...BASE_ENV, SITES_STORE: "memory", IMAGE_ADAPTER: "kie", IMAGE_PRICES_MINOR: prices,
      IMAGE_VENDOR_COST_MICROS: costs, KIE_API_KEY: "k".repeat(16),};
    expect(parseServerEnv(kie).images).toMatchObject({
      config: { adapter: "kie", environment: "production", currency: "usd", prices: JSON.parse(prices) },
      apiKey: "k".repeat(16), vendorCostMicros: JSON.parse(costs),});
    expect(parseServerEnv({ ...BASE_ENV, SITES_STORE: "memory", IMAGE_ADAPTER: "fake", IMAGE_ENVIRONMENT: "test" }).images?.config.adapter)
      .toBe("fake");
    checkBadEnv(parseServerEnv, BASE_ENV, [
      [{ SITES_STORE: "r2", R2_BUCKET: "zs-sites" }, /R2_ENDPOINT: is required.*R2_ACCESS_KEY_ID.*R2_SECRET_ACCESS_KEY/],
      [{ SITES_STORE: "r2", ...r2, R2_ENDPOINT: "http://acct.r2.cloudflarestorage.com" }, /R2_ENDPOINT/],
      [{ SESSION_CHECK: "supabase", SUPABASE_URL: "https://abcd.supabase.co",
        DATABASE_URL: "postgres://zs_runtime@db.example.com:5432/postgres", DATABASE_CA_CERT: CA, SITES_STORE: "memory" },
        /memory is for local runs/], [{ DOCUMENT_INTAKE_WORKER_TOKEN: tok }, /needs SITES_STORE/],
      ...["short-intake-token", `${"s".repeat(20)} ${"s".repeat(20)}`, `${tok}\u0394`, " ".repeat(40)]
        .map((t) => [{ SITES_STORE: "memory", DOCUMENT_INTAKE_WORKER_TOKEN: t }, /DOCUMENT_INTAKE_WORKER_TOKEN/] as const),
      [{ IMAGE_PRICES_MINOR: prices }, /IMAGE_PRICES_MINOR needs IMAGE_ADAPTER/],
      [{ SITES_STORE: "memory", IMAGE_ADAPTER: "fake" }, /cannot run in production/],
      [{ SITES_STORE: "memory", IMAGE_ADAPTER: "higgsfield", IMAGE_ENVIRONMENT: "development", IMAGE_PRICES_MINOR: prices }, /not built/],
    ], ["short-intake-token"]);
    checkBadEnv(parseServerEnv, kie, [
      [{ IMAGE_PRICES_MINOR: undefined }, /needs its prices/], [{ KIE_API_KEY: undefined }, /needs KIE_API_KEY/],
      [{ IMAGE_ADAPTER: "fal" }, /needs FAL_API_KEY/], [{ IMAGE_VENDOR_COST_MICROS: undefined }, /needs IMAGE_VENDOR_COST_MICROS/],
      [{ IMAGE_PRICES_MINOR: "{" }, /not JSON/], [{ IMAGE_PRICES_MINOR: JSON.stringify({ background_remove: 10 }) }, /one whole number/],
      [{ SITES_STORE: undefined }, /IMAGE_ADAPTER needs SITES_STORE/],]);
    expect(() => parseImageEnv({ IMAGE_ADAPTER: "fake", IMAGE_ENVIRONMENT: "test" }, "postgres://zs_runtime@db.example.com:5432/zs"))
      .toThrow(/IMAGE_ADAPTER=fake needs a loopback database URL/);
    expect(parseImageRunnerEnv({ IMAGE_ADAPTER: "kie" })).toBeNull();
    const wk = { IMAGE_WORKER: "on", IMAGE_DATABASE_URL: LOCAL_URL, IMAGE_SERVICE_DATABASE_URL: LOCAL_URL, ...r2 };
    expect(() => parseImageRunnerEnv(wk)).toThrow(/IMAGE_WORKER=on needs IMAGE_ADAPTER/);
    expect(() => parseImageRunnerEnv({ ...wk, IMAGE_DATABASE_URL: undefined, IMAGE_ADAPTER: "fake", IMAGE_ENVIRONMENT: "test" }))
      .toThrow(/IMAGE_DATABASE_URL/);
    expect(parseImageRunnerEnv({ ...wk, IMAGE_ADAPTER: "fake", IMAGE_ENVIRONMENT: "test" }))
      .toMatchObject({ intervalMs: 15_000, images: { config: { adapter: "fake" } }, r2: { bucket: "zs-sites" } });
  });
});
