import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import {
  DOCUMENT_INTAKE_APPLY_PATH, DOCUMENT_INTAKE_UPLOAD_PATH, DOCUMENT_INTAKE_WORKER_PREFIX, INTAKE_APPLY_BODY_LIMIT,
  INTAKE_FILENAME_HEADER, type ApiErrorCode, type SiteObjectStore,
} from "@zs/contracts";
import {
  apiErrorBody, AuthUnavailable, authenticate, ConnectionsRefused, createBookingLinkProvider, createBrowserSession,
  createConnectionsSession, createDocumentIntakeSession, createEnrichmentSession, createExportSession, createFollowUpAgent,
  createOutreachSession, createShopifyClaimsSession, createTemplateSession, createTemplatedAgents, createTranscriptionSession, DatabaseUnavailable,
  mapError, SiteStoreUnavailable, type AutomationEdgeConfig, type DocumentIntakeConfig, type EnrichmentConfigInput,
  type FollowUpAgentConfig, type ImageDependencies, type OutreachAccessInput, type Session, type SessionCheck,
  type SiteCompiler, type StripeClient, type StripePlansClient, type TemplatedAgentsConfig, type TranscriptionConfig,
} from "@zs/core";
import type { ScopedDatabase, Transaction, TransactionOptions } from "@zs/db";
import { Unauthenticated, type TokenVerifier } from "./auth.js";
import { responseHeaders } from "./response-headers.js";
import { CORE_V1_ROUTES, MEDIA_UPLOAD_PATH, SITE_BLOB_PATH, mediaRoutes, siteRoutes } from "./routes/core.js";
import {
  AUTOMATION_SITES_PREFIX, activepiecesRoutes, agentKindRoutes, agentStopRoutes, automationSiteRoutes, connectionsRoutes,
  enrichmentRoutes, exportRoutes, followUpRoutes, outreachRoutes, shopifyClaimsRoutes,
} from "./routes/features.js";
import {
  browserRoutes, browserRunnerRoutes, intakeMemberRoutes, intakeWorkerAuth, intakeWorkerRoutes,
  transcriptionRoutes, workerAuth, workerRoutes,
  type BrowserApiConfig, type DocumentIntakeApiConfig, type TranscriptionApiConfig,
} from "./routes/workers.js";
import { MCP_PATH, mcpRoutes } from "./mcp/routes.js";
import { ACTIVEPIECES_INBOUND_PREFIX, activepiecesInboundRoutes } from "./public/activepieces.js";
import { connectionsCallbackRoutes, type ConnectionsApiConfig } from "./public/connections.js";
import { googleCalendarRoutes, type GoogleCalendarConfig } from "./public/google-calendar.js";
import { createPostgresRateLimiter } from "./public/postgres-limiter.js";
import { resendInboundWebhookRoutes, type ResendInboundWebhookConfig } from "./public/resend-inbound-webhook.js";
import { resendWebhookRoutes, type ResendWebhookConfig } from "./public/resend-webhook.js";
import { publicRoutes, RateLimited, type PublicIntakeConfig } from "./public/routes.js";
import { shopifyEmbeddedRoutes } from "./public/shopify-embedded.js";
import { SIGN_IN_LIMIT_PREFIX, signInLimitRoutes, type SignInLimitConfig } from "./public/sign-in-limit.js";
import { SIGN_UP_PREFIX, signUpRoutes, type SignUpApiConfig } from "./public/sign-up.js";
import { stripeWebhookRoutes, type StripeWebhookConfig } from "./public/stripe-webhook.js";
import { twilioWebhookRoutes, type TwilioWebhookConfig } from "./public/twilio-webhook.js";
import { unsubscribeRoutes, type UnsubscribeConfig } from "./public/unsubscribe.js";

export interface AppConfig {
  readonly allowedOrigins: readonly string[]; readonly requestTimeoutMs?: number; readonly usageWriteTimeoutMs?: number;
}
export interface AppDependencies {
  readonly verifier: TokenVerifier; readonly sessionCheck: SessionCheck; readonly clock: { now(): Date };
  readonly db: ScopedDatabase; readonly generateId: () => string; readonly config: AppConfig;
  readonly publicIntake?: PublicIntakeConfig;
  readonly sites?: { readonly store: SiteObjectStore; readonly compiler: SiteCompiler; readonly syncTimeoutMs?: number };
  readonly images?: ImageDependencies; readonly unsubscribe?: UnsubscribeConfig; readonly signInLimit?: SignInLimitConfig;
  readonly followUp?: FollowUpAgentConfig; readonly templated?: Omit<TemplatedAgentsConfig, "bookingLink">;
  readonly resendWebhook?: ResendWebhookConfig; readonly resendInboundWebhook?: ResendInboundWebhookConfig;
  readonly stripe?: StripeClient; readonly stripePlans?: StripePlansClient; readonly shopifyAppHandle?: string;
  readonly stripeWebhook?: StripeWebhookConfig; readonly googleCalendar?: GoogleCalendarConfig;
  readonly connections?: ConnectionsApiConfig; readonly twilioWebhook?: TwilioWebhookConfig;
  readonly activepieces?: AutomationEdgeConfig; readonly browser?: BrowserApiConfig;
  readonly enrichment?: EnrichmentConfigInput; readonly transcription?: TranscriptionConfig & TranscriptionApiConfig;
  readonly documentIntake?: DocumentIntakeConfig & DocumentIntakeApiConfig; readonly outreach?: OutreachAccessInput;
  /** approvals.md A-18: the public half of the key pair that signs alerts. Absent, no phone can turn them on. */
  readonly alerts?: { readonly publicKey: string };
  readonly signUp?: SignUpApiConfig;
  readonly onError?: (error: unknown) => void; readonly ready?: () => Promise<boolean>;
}
export interface AppEnv { Variables: { session: Session; signal: AbortSignal; deadline: number } }

const HTTP_ERROR_CODES: Partial<Record<number, ApiErrorCode>> = {
  401: "Unauthorized", 403: "Forbidden", 404: "NotFound", 409: "Conflict",
};
const OUTREACH_IMPORT_PATH = /^\/v1\/outreach\/campaigns\/[^/]+\/prospects$/;
const DEADLINE_PATHS = ["/v1/*", "/public/v1/*", "/webhooks/*", "/oauth/*", `${ACTIVEPIECES_INBOUND_PREFIX}/*`, "/worker/v1/*"];

function withDeadline(db: ScopedDatabase, signal: AbortSignal, remainingMs: () => number): ScopedDatabase {
  const platform = db.platform?.bind(db);
  const opts = (options?: TransactionOptions) => ({ signal, remainingMs, ...options });
  return {
    tenant: (tenantId, work, options) => db.tenant(tenantId, work, opts(options)),
    withoutTenant: (work, options) => db.withoutTenant(work, opts(options)),
    ...(platform ? { platform: <T>(work: (tx: Transaction) => Promise<T>, options?: TransactionOptions) => platform(work, opts(options)) } : {}),
  };
}
const unavailable = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  const fail = () => reject(new DatabaseUnavailable("aborted"));
  if (signal.aborted) fail(); else signal.addEventListener("abort", fail, { once: true });
});

export function createApp(deps: AppDependencies) {
  const { usageWriteTimeoutMs, requestTimeoutMs = 10_000 } = deps.config;
  if (usageWriteTimeoutMs !== undefined && !(Number.isInteger(usageWriteTimeoutMs) && usageWriteTimeoutMs >= 1 && usageWriteTimeoutMs <= 2 ** 31 - 1))
    throw new RangeError("usageWriteTimeoutMs must be a whole number of milliseconds from 1 to 2147483647");
  const app = new Hono<AppEnv>();
  const origins = new Set(deps.config.allowedOrigins);
  // responseHeaders first so it covers CORS preflight, 404s, and every handler error.
  app.use("*", responseHeaders);
  app.use("*", cors({
    origin: (o) => (origins.has(o) ? o : null),
    allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "Mcp-Protocol-Version", INTAKE_FILENAME_HEADER],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"], maxAge: 600,
  }));
  app.get("/healthz", (c) => c.json({ ok: true }));
  if (deps.ready) app.get("/readyz", async (c) => (await deps.ready!().catch(() => false)) ? c.json({ ok: true })
    : c.json(mapError(new DatabaseUnavailable("connect")).body, 503, { "Retry-After": "1", "Cache-Control": "no-store" }));
  const deadline: MiddlewareHandler<AppEnv> = async (c, next) => {
    const raw = c.req.raw.signal;
    if (raw?.aborted) throw new DatabaseUnavailable("aborted");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const abort = () => controller.abort();
    raw?.addEventListener("abort", abort, { once: true });
    c.set("signal", controller.signal); c.set("deadline", deps.clock.now().getTime() + requestTimeoutMs);
    const work = next(); work.catch(() => undefined);
    try { await Promise.race([work, unavailable(controller.signal)]); }
    finally { clearTimeout(timer); raw?.removeEventListener("abort", abort); }
  };
  for (const path of DEADLINE_PATHS) app.use(path, deadline);

  let pgLimiter: ReturnType<typeof createPostgresRateLimiter> | undefined;
  const limiter = () => (pgLimiter ??= createPostgresRateLimiter(deps.db, deps.clock));
  const { publicIntake, stripe, stripePlans, shopifyAppHandle, twilioWebhook, googleCalendar: cal, connections: conn } = deps;
  const { transcription, documentIntake: intake, images, browser, followUp, enrichment, activepieces, sites, outreach } = deps;
  const bookingCfg = publicIntake && { secret: publicIntake.keySecrets.current, publicBaseUrl: publicIntake.publicBaseUrl };
  const edge = {
    db: deps.db, clock: deps.clock, generateId: deps.generateId,
    ...(bookingCfg ? { bookingKeys: bookingCfg } : {}),
    ...(stripe ? { billing: { stripe, ...(stripePlans ? { plans: stripePlans } : {}) } } : {}),
    ...(shopifyAppHandle ? { shopifyBilling: { appHandle: shopifyAppHandle } } : {}),
    ...(twilioWebhook ? { voiceWebhook: true } : {}), testerCodes: { limiter: limiter() },
    ...(cal ? { calendar: { google: cal.google, stateSecrets: cal.stateSecrets, tokenPublicKey: cal.tokenPublicKey } } : {}),
    ...(conn ? { connections: {
      connector: conn.connector, stateSecrets: conn.stateSecrets, limiter: conn.limiter ?? limiter(),
      ...(conn.reportQuota ? { report: conn.reportQuota } : {}), ...(conn.shopify ? { shopify: conn.shopify } : {}),
      orderReplies: conn.orderReplies,
    } } : {}),
    ...(sites ? { sites } : {}), ...(images ? { images } : {}), ...(outreach ? { outreach } : {}),
    ...(deps.alerts ? { alerts: deps.alerts } : {}),
  };
  const requestEdge = (c: Context<AppEnv>) => {
    const timeLeft = () => c.var.deadline - deps.clock.now().getTime();
    return { ...edge, db: withDeadline(edge.db, c.var.signal, timeLeft), timeLeft };
  };

  // Anonymous, webhook, OAuth, MCP, automation, and worker routes mount before /v1 member auth.
  if (publicIntake) { const r = publicRoutes(edge, publicIntake, requestEdge); app.route("/public/v1", r.api); app.route("/", r.site); }
  if (deps.unsubscribe) app.route("/public/v1", unsubscribeRoutes(edge, deps.unsubscribe, requestEdge));
  if (deps.signInLimit) app.route(SIGN_IN_LIMIT_PREFIX, signInLimitRoutes(edge, deps.signInLimit));
  if (deps.signUp) app.route(SIGN_UP_PREFIX, signUpRoutes(edge, { limiter: limiter(), ...deps.signUp }));
  if (deps.resendWebhook) app.route("/", resendWebhookRoutes(edge, deps.resendWebhook, requestEdge));
  if (deps.resendInboundWebhook) app.route("/", resendInboundWebhookRoutes(edge, deps.resendInboundWebhook, requestEdge));
  if (deps.stripeWebhook) app.route("/", stripeWebhookRoutes(edge, deps.stripeWebhook, requestEdge));
  if (cal) app.route("/", googleCalendarRoutes(cal, requestEdge));
  if (conn) app.route("/", connectionsCallbackRoutes(conn, requestEdge));
  if (conn?.shopify) app.route("/public/v1/shopify/embedded", shopifyEmbeddedRoutes({
    clientIp: conn.clientIp, shopifyAppHandle, addressSecret: conn.embeddedAddressSecret,
  }, requestEdge));
  if (twilioWebhook) app.route("/", twilioWebhookRoutes(edge, twilioWebhook, requestEdge));
  if (activepieces) {
    app.route(ACTIVEPIECES_INBOUND_PREFIX, activepiecesInboundRoutes(activepieces, requestEdge));
    // H-5: /mcp rides on automation key; H-8 usage write runs off request deadline on raw db.
    app.use(MCP_PATH, deadline).route(MCP_PATH, mcpRoutes({
      keySecrets: activepieces.keySecrets, limiter: limiter(),
      usage: { db: deps.db, clock: deps.clock, ...(usageWriteTimeoutMs === undefined ? {} : { timeoutMs: usageWriteTimeoutMs }) },
      ...(deps.onError ? { report: deps.onError } : {}),
    }, requestEdge));
    if (sites) app.use(`${AUTOMATION_SITES_PREFIX}/*`, deadline)
      .route(AUTOMATION_SITES_PREFIX, automationSiteRoutes({ keySecrets: activepieces.keySecrets, limiter: limiter() }, requestEdge));
  }
  if (browser?.runner) app.use("/browser-runner/v1/*", deadline).route("/browser-runner/v1", browserRunnerRoutes(browser.runner));
  const transcriptionFor = (c: Context<AppEnv>) => createTranscriptionSession(requestEdge(c), transcription!);
  if (transcription) app.use("/worker/v1/*", workerAuth(transcription)).route("/worker/v1/transcription", workerRoutes(transcriptionFor));
  // DL-5: document-intake worker prefix MUST mount before /v1 bodyLimit and memberAuth.
  const intakeFor = (c: Context<AppEnv>) => createDocumentIntakeSession(requestEdge(c), intake!);
  if (intake) app.use(`${DOCUMENT_INTAKE_WORKER_PREFIX}/*`, intakeWorkerAuth(intake))
    .route(DOCUMENT_INTAKE_WORKER_PREFIX, intakeWorkerRoutes(intakeFor));

  const tooLarge = (c: Context<AppEnv>) => c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413);
  const [jsonLimit, intakeApplyLimit, outreachImportLimit] = [64 * 1024, INTAKE_APPLY_BODY_LIMIT, 1024 * 1024]
    .map((maxSize) => bodyLimit({ maxSize, onError: tooLarge }));
  app.use("/v1/*", (c, next) => {
    const { path, method } = c.req;
    if (path === DOCUMENT_INTAKE_UPLOAD_PATH || (sites !== undefined && method === "PUT" && SITE_BLOB_PATH.test(path))
      || (images && method === "POST" && path === MEDIA_UPLOAD_PATH)) return next();
    if (method === "POST" && OUTREACH_IMPORT_PATH.test(path)) return outreachImportLimit!(c, next);
    return (DOCUMENT_INTAKE_APPLY_PATH.test(path) ? intakeApplyLimit! : jsonLimit!)(c, next);
  });
  app.use("/v1/*", async (c, next) => {
    const match = /^Bearer ([A-Za-z0-9_\-.]+)$/.exec(c.req.header("Authorization") ?? "");
    if (!match) throw new Unauthenticated();
    c.set("session", await authenticate(requestEdge(c), deps.verifier, deps.sessionCheck, match[1]!));
    await next();
  });

  for (const [path, routes] of CORE_V1_ROUTES) app.route(path, routes);
  if (sites) app.route("/v1/sites", siteRoutes);
  if (images) app.route("/v1/media", mediaRoutes);
  if (outreach) app.route("/v1/outreach", outreachRoutes((c) => createOutreachSession(requestEdge(c), c.var.session.principal)));
  if (conn) app.route("/v1/connections", connectionsRoutes((c) => createConnectionsSession(requestEdge(c), c.var.session.principal)));
  if (conn?.shopify) app.route("/v1/shopify/claims", shopifyClaimsRoutes((c) => createShopifyClaimsSession(requestEdge(c), c.var.session.principal)));
  if (activepieces) app.route("/v1/integrations/activepieces", activepiecesRoutes(activepieces, requestEdge));
  app.route("/v1/agents/followup", followUpRoutes(followUp && ((c) => createFollowUpAgent(requestEdge(c), followUp))));
  app.route("/v1/agents/stop", agentStopRoutes());
  const bookingLink = bookingCfg ? createBookingLinkProvider(bookingCfg) : null;
  const templated = { ...(deps.templated ?? { maxCandidatesPerRun: 20 }), ...(bookingLink ? { bookingLink } : {}) };
  app.route("/v1/agents", agentKindRoutes({
    session: (c) => createTemplateSession(requestEdge(c), c.var.session.principal),
    agents: (c) => createTemplatedAgents(requestEdge(c), templated),
  }));
  if (browser) app.route("/v1/browser", browserRoutes(browser, (c) =>
    createBrowserSession(requestEdge(c), c.var.session.principal, { config: browser.config, artifacts: browser.artifacts })));
  app.route("/v1", enrichmentRoutes((c) => createEnrichmentSession(requestEdge(c), c.var.session.principal, enrichment)));
  app.route("/v1/exports", exportRoutes((c) => createExportSession(requestEdge(c), c.var.session.principal)));
  if (transcription) app.route("/v1/transcriptions", transcriptionRoutes(transcriptionFor));
  if (intake) app.route("/v1/document-intake", intakeMemberRoutes(intakeFor));

  app.notFound((c) => c.json(apiErrorBody("NotFound", "Route not found"), 404));
  app.onError((error, c) => {
    if (error instanceof RateLimited)
      return c.json(apiErrorBody("RateLimited", "Too many requests"), 429, { "Retry-After": String(error.retryAfterSeconds) });
    if (error instanceof ConnectionsRefused && error.kind === "rate_limited")
      return c.json(mapError(error).body, 429, { "Retry-After": String(error.retryAfterSeconds ?? 60), "Cache-Control": "no-store" });
    if (error instanceof Unauthenticated) return c.json(mapError(error).body, 401, { "WWW-Authenticate": "Bearer" });
    if (error instanceof HTTPException && error.status < 500) {
      const code = HTTP_ERROR_CODES[error.status] ?? "ValidationFailed";
      return c.json(apiErrorBody(code, error.message || code), error.status, error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {});
    }
    const mapped = mapError(error);
    if (mapped.status === 500 || error instanceof AuthUnavailable || error instanceof SiteStoreUnavailable) deps.onError?.(error);
    if (mapped.status === 503) {
      const { path } = c.req;
      return c.json(mapped.body, 503, {
        "Retry-After": "1",
        ...(path.startsWith("/public/") || path.startsWith("/oauth/") ? { "Cache-Control": "no-store" } : {}),
        ...(path.startsWith("/oauth/") ? { "Referrer-Policy": "no-referrer" } : {}),
      });
    }
    return c.json(mapped.body, mapped.status);
  });
  return app;
}
export type App = ReturnType<typeof createApp>;
export { allowAllBots, type BotCheck, type PublicIntakeConfig } from "./public/routes.js";
export type {
  UnsubscribeConfig, SignInLimitConfig, ResendWebhookConfig, ResendInboundWebhookConfig, StripeWebhookConfig,
  GoogleCalendarConfig, ConnectionsApiConfig, TwilioWebhookConfig, TranscriptionApiConfig, DocumentIntakeApiConfig,
  SignUpApiConfig,
};
export { createMemoryRateLimiter, DEFAULT_RATE_LIMITS, type RateLimiter, type RateLimits } from "./public/limiter.js";
export { createPostgresRateLimiter } from "./public/postgres-limiter.js";
export { createHs256Verifier, createJwksVerifier, Unauthenticated, type TokenVerifier, type VerifiedToken } from "./auth.js";
