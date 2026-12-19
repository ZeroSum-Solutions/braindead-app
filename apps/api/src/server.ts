import { randomUUID } from "node:crypto";
import { assertRuntimeLogin, checkDatabase, createRuntimePool, createScopedDatabase } from "@zs/db";
import {
  createGoogleClient, createHttpConnectorPort, createHttpShopifyPort, createKindSiteCompiler, createMemorySiteStore,
  createSessionCheckFromConfig, createStripeClient, createStripePlansClient, plainSiteCompiler,
  type EnrichmentConfigInput, type SiteCompiler,
} from "@zs/core";
import { createApp, DEFAULT_RATE_LIMITS, type RateLimits } from "./app.js";
import { createVerifierFromConfig } from "./auth.js";
import type { ServerEnv } from "./config.js";
import { createIntakeFileStore } from "./intake-sweep/store.js";
import { createPostgresRateLimiter } from "./public/postgres-limiter.js";
import { createR2SiteStore } from "./sites/r2-s3.js";

/** Builds the runtime pool (assertRuntimeLogin-verified) and Hono app for main.ts and vercel.ts. */
export async function createServer(
  env: ServerEnv, clock: { now(): Date },
  options: { readonly siteCompiler?: SiteCompiler; readonly enrichment?: EnrichmentConfigInput } = {},
) {
  const pool = createRuntimePool({
    connectionString: env.databaseUrl, max: env.databasePoolMax, connectionTimeoutMs: env.connectTimeoutMs, applicationName: "zs-api",
    ...(env.databaseCaCert === undefined ? {} : { ssl: { ca: env.databaseCaCert, rejectUnauthorized: true } }),
    onError: ({ code, message }) => console.error("Database pool error", code ?? "", message),
  });
  await assertRuntimeLogin(pool).catch(async (error: unknown) => { await pool.end(); throw error; });
  // cancel: "none" is required behind Supavisor transaction pooling (port 6543).
  const db = createScopedDatabase(pool, { cancel: "none", onResetFailure: (e) => console.error("Session reset failed; connection discarded", e) });
  const limits = (overrides: Readonly<Record<string, number>>): Partial<RateLimits> =>
    Object.fromEntries(Object.entries(overrides).map(([k, limit]) => [k, { ...DEFAULT_RATE_LIMITS[k as keyof RateLimits], limit }]));
  const shared = env.rateLimitStore === "postgres" ? { limiter: createPostgresRateLimiter(db, clock) } : {};
  const sites = env.sites === null ? undefined : {
    store: env.sites.store.kind === "memory" ? createMemorySiteStore() : createR2SiteStore(env.sites.store, { fetch: globalThis.fetch, clock }),
    compiler: createKindSiteCompiler({ plain: plainSiteCompiler, ...(options.siteCompiler === undefined ? {} : { publisher: options.siteCompiler }) }),
  };
  const connPort = env.connections && { workerUrl: env.connections.workerUrl, env: env.connections.env, secrets: { current: env.connections.internalSecret }, clock };
  const app = createApp({
    verifier: createVerifierFromConfig(env.jwt, clock), sessionCheck: createSessionCheckFromConfig(env.sessionCheck, { db, clock }),
    clock, db, generateId: randomUUID, config: { allowedOrigins: env.allowedOrigins, requestTimeoutMs: env.requestTimeoutMs },
    ...(options.enrichment === undefined ? {} : { enrichment: options.enrichment }),
    ...(env.publicIntake === null ? {} : { publicIntake: { ...env.publicIntake, limits: limits(env.publicIntake.limitOverrides), ...shared } }),
    ...(sites === undefined ? {} : { sites }),
    ...(env.images === null || sites === undefined ? {} : { images: { store: sites.store, config: env.images.config } }),
    ...(env.documentIntake === null || sites === undefined ? {} : {
      documentIntake: { store: createIntakeFileStore(sites.store), workerToken: env.documentIntake.workerToken },
    }),
    ...(env.unsubscribe === null ? {} : { unsubscribe: { ...env.unsubscribe, limits: limits(env.unsubscribe.limitOverrides), ...shared } }),
    ...(env.signInLimiterSecrets === null ? {} : { signInLimit: { secrets: env.signInLimiterSecrets, ...shared } }),
    ...(env.resendWebhook === null ? {} : {
      resendWebhook: {
        secrets: env.resendWebhook.secrets,
        report: ({ id, type, outcome }) => {
          if (!outcome.handled && outcome.reason !== "no_suppression")
            console.warn("Resend webhook not applied", { id, type, reason: outcome.reason });
        },
      },
    }),
    ...(env.resendInboundWebhook === null ? {} : {
      resendInboundWebhook: {
        ...env.resendInboundWebhook,
        // IE-4, IE-17: IDs and reasons only (never address, subject, or body).
        report: ({ id, emailId, outcome }) => {
          if (!outcome.handled) {
            console.warn("Resend inbound email not received", {
              id, emailId, reason: outcome.reason,
              ...("receivedForUnrouted" in outcome && outcome.receivedForUnrouted > 0
                ? { receivedForUnrouted: outcome.receivedForUnrouted } : {}),
            });
          } else {
            const over = outcome.tenants.filter((t) => t.outcome === "over_admission").map((t) => t.tenantId);
            if (over.length > 0)
              console.warn("Resend inbound email over admission", { id, emailId, reason: "over_admission", tenantIds: over });
            if (outcome.receivedForUnrouted > 0)
              console.warn("Resend inbound email received_for unrouted", { id, emailId, receivedForUnrouted: outcome.receivedForUnrouted });
          }
        },
      },
    }),
    ...(env.stripe === null ? {} : {
      stripe: createStripeClient({ config: env.stripe.client }),
      ...(env.plans === null ? {} : { stripePlans: createStripePlansClient({ stripe: env.stripe.client, plans: env.plans }) }),
      stripeWebhook: {
        ...env.stripe.webhook,
        report: ({ id, type, outcome }) => {
          if (outcome === "other_mode") console.warn("Stripe webhook from the other mode dropped", { id, type });
        },
      },
    }),
    ...(env.shopifyAppHandle === null ? {} : { shopifyAppHandle: env.shopifyAppHandle }),
    ...(env.google === null ? {} : {
      googleCalendar: {
        google: createGoogleClient({ config: env.google.client }), stateSecrets: env.google.stateSecrets,
        tokenPublicKey: env.google.tokenPublicKey, returnUrl: env.google.returnUrl, channelSecret: env.google.channelSecret,
        report: (e) => { if (e.route === "callback" && !["connected", "staged", "denied"].includes(e.outcome)) console.warn("Google OAuth callback", e); },
      },
    }),
    ...(env.connections === null || connPort === null ? {} : {
      connections: {
        connector: createHttpConnectorPort(connPort), shopify: createHttpShopifyPort(connPort),
        ...(env.publicIntake === null ? {} : { clientIp: env.publicIntake.clientIp }), stateSecrets: env.connections.stateSecrets,
        returnUrl: env.connections.returnUrl, embeddedAddressSecret: env.connections.embeddedAddressSecret,
        reportQuota: (e) => {
          if (["failed", "capped", "commit_unknown"].includes(e.outcome)) console.warn("Connections connect refund", e);
        },
        report: (e) => {
          if (e.outcome.startsWith("error:") && !["error:browser_mismatch", "error:rate_limited"].includes(e.outcome))
            console.warn("Connections callback", e);
        },
      },
    }),
    ...(env.twilioWebhook === null ? {} : {
      twilioWebhook: {
        ...env.twilioWebhook, ...shared,
        report: (e) => {
          if (!e.outcome.handled && e.outcome.reason !== "not_a_keyword")
            console.warn("Twilio webhook not applied", { kind: e.kind, messageSid: e.messageSid, reason: e.outcome.reason });
        },
      },
    }),
    ...(env.outreach === null ? {} : { outreach: env.outreach }),
    ...(env.activepieces === null ? {} : {
      activepieces: { keySecrets: env.activepieces.keySecrets, urlPolicy: { allowLoopback: env.activepieces.allowLoopback } },
    }),
    onError: (error) => console.error("Unhandled API error", error), ready: () => checkDatabase(pool),
  });
  return { app, pool };
}
