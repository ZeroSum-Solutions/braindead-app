import { CONNECT_ATTEMPT_HEADER, CONNECT_GRANT_HEADER, SITE_BLOB_MAX_BYTES } from "@zs/contracts";
import {
  apiErrorBody, createAutomationAdmin, createAutomationInbound, createAutomationSites, type AutomationEdgeConfig,
  type AutomationKeySecrets, type EdgeDependencies, type EnrichmentSession, type ExportSession, type FollowUpAgent,
  type TemplateSession, type TemplatedAgents, type createConnectionsSession, type createOutreachSession, type createShopifyClaimsSession,
} from "@zs/core";
import { takeTokenLimit } from "../mcp/routes.js";
import type { RateLimit, RateLimiter } from "../public/limiter.js";
import {
  deferredJsonBody, idempotencyKey as key, jsonBody as body, makeApp, mountSiteRoutes, noStore, pid, readStreamBytes, routes,
  type AppContext, type RouteDef,
} from "./request.js";

export interface TemplateRouteFactories {
  readonly session: (c: AppContext) => TemplateSession;
  readonly agents: (c: AppContext) => TemplatedAgents;
}
export interface AutomationSitesRouteConfig { readonly keySecrets: AutomationKeySecrets; readonly limiter: RateLimiter }
export const AUTOMATION_SITES_PREFIX = "/automation/v1/sites", BLOB_LIMIT_BYTES = SITE_BLOB_MAX_BYTES;
export const SITES_MINUTE_LIMIT: RateLimit = { limit: 30, windowMs: 60_000 };
export const SITES_HOUR_LIMIT: RateLimit = { limit: 300, windowMs: 3_600_000 };

const noStoreApp = () => makeApp((a) => a.use("*", noStore));

export function activepiecesRoutes(config: AutomationEdgeConfig, requestEdge: (c: AppContext) => EdgeDependencies) {
  const admin = (c: AppContext) => createAutomationAdmin(requestEdge(c), config, c.var.session.principal);
  return routes([
    ["get", "/webhooks", (c) => admin(c).listEndpoints()],
    ["post", "/webhooks", async (c) => admin(c).createEndpoint(await body(c), key(c)), 201],
    ["post", "/webhooks/:id/update", async (c) => admin(c).updateEndpoint(pid(c), await body(c), key(c))],
    ["post", "/webhooks/:id/rotate", async (c) => admin(c).rotateEndpointSecret(pid(c), await body(c), key(c))],
    ["get", "/webhooks/:id/deliveries", (c) => admin(c).listDeliveries(pid(c), c.req.query())],
    ["post", "/deliveries/:id/replay", async (c) => admin(c).replayDelivery(pid(c), await body(c), key(c))],
    ["get", "/tokens", (c) => admin(c).listTokens()],
    ["post", "/tokens", async (c) => admin(c).createToken(await body(c), key(c)), 201],
    ["get", "/scopes", (c) => admin(c).listScopes()],
    ["get", "/tokens/:id/usage", (c) => admin(c).tokenUsage(pid(c))],
    ["post", "/tokens/:id/revoke", async (c) => admin(c).revokeToken(pid(c), await body(c), key(c))],
  ], noStoreApp());
}

export const followUpRoutes = (agentFor?: (c: AppContext) => FollowUpAgent) => routes([
  ["get", "/", (c) => c.var.session.getFollowUpStatus()],
  ["put", "/settings", async (c) => c.var.session.updateFollowUpSettings(await body(c), key(c))],
  ...(["kill", "resume"] as const).map((op): RouteDef =>
    ["post", `/${op}`, async (c) => c.var.session[`${op}FollowUp`](await body(c), key(c))]),
  ["get", "/runs", (c) => c.var.session.listFollowUpRuns(c.req.query())],
  ["get", "/runs/:id", (c) => c.var.session.getFollowUpRun(pid(c))],
  ...(agentFor ? ([["post", "/runs", async (c) => agentFor(c).runForMember(c.var.session.principal, await body(c), key(c)), 201]] satisfies RouteDef[]) : []),
]);

/** G-28: the tenant stop, and the owner's decision on each send it holds. */
export const agentStopRoutes = () => routes([
  ["get", "/", (c) => c.var.session.getAgentStop()],
  ["post", "/", async (c) => c.var.session.stopAgents(await body(c), key(c))],
  ["post", "/resume", async (c) => c.var.session.resumeAgents(await body(c), key(c))],
  ["post", "/sends/:id/release", async (c) => c.var.session.releaseHeldSend(pid(c), await body(c), key(c))],
  ["post", "/sends/:id/discard", async (c) => c.var.session.discardHeldSend(pid(c), await body(c), key(c))],
]);

export function agentKindRoutes(templates?: TemplateRouteFactories) {
  const k = (c: AppContext) => pid(c, "agentKind");
  const extra: RouteDef[] = templates ? [
    ["get", "/:agentKind/template", (c) => templates.session(c).getTemplate(k(c))],
    ["post", "/:agentKind/template/revisions", async (c) => templates.session(c).createRevision(k(c), await body(c), key(c)), 201],
    ["post", "/:agentKind/template/approve", async (c) => templates.session(c).approveTemplate(k(c), await body(c), key(c))],
    ["post", "/:agentKind/template-suggestion", async (c) => templates.agents(c).suggest(c.var.session.principal, k(c), await body(c), key(c))],
    ["post", "/:agentKind/runs", async (c) => templates.agents(c).runForMember(c.var.session.principal, k(c), await body(c), key(c)), 201],
  ] : [];
  return routes([
    ["get", "/:agentKind", (c) => c.var.session.getAgentKindStatus(k(c))],
    ["put", "/:agentKind/settings", async (c) => c.var.session.updateAgentKindSettings(k(c), await body(c), key(c))],
    ...(["kill", "resume"] as const).map((op): RouteDef =>
      ["post", `/:agentKind/${op}`, async (c) => c.var.session[`${op}AgentKind`](k(c), await body(c), key(c))]),
    ...extra,
  ]);
}

// C-4/C-5/C-13: deferredJsonBody ensures callers without `integrations` receive 403 before 400.
export const connectionsRoutes = (session: (c: AppContext) => ReturnType<typeof createConnectionsSession>) => routes([
  ["get", "/", (c) => session(c).list()],
  ["get", "/pending", (c) => session(c).pending(c.req.header(CONNECT_GRANT_HEADER))],
  ["post", "/confirm", async (c) => session(c).confirm(c.req.header(CONNECT_GRANT_HEADER), await deferredJsonBody(c))],
  ["delete", "/pending", (c) => session(c).cancel(
    { grant: c.req.header(CONNECT_GRANT_HEADER), attempt: c.req.header(CONNECT_ATTEMPT_HEADER) }, c.var.signal)],
  ["post", "/:id/disconnect", (c) => session(c).disconnect(pid(c), key(c), c.var.signal)],
], noStoreApp().post("/:toolkit/connect", async (c) => {
  const { authorizeUrl, attempt } = await session(c).start(pid(c, "toolkit"), await deferredJsonBody(c), c.var.signal);
  c.header(CONNECT_ATTEMPT_HEADER, attempt);
  return c.json({ authorizeUrl }, 200);
}));

export const enrichmentRoutes = (sessionFor: (c: AppContext) => EnrichmentSession) => routes([
  ["post", "/enrichment/requests", async (c) => sessionFor(c).requestEnrichment(await body(c), key(c)), 201],
  ["get", "/enrichment/proposals", (c) => sessionFor(c).listProposals()],
  ["get", "/enrichment/requests/:id", (c) => sessionFor(c).getRequest(pid(c))],
  ["get", "/contacts/:id/enrichment", (c) => sessionFor(c).getContactEnrichment(pid(c))],
  ["post", "/contacts/:id/enrichment/block", async (c) => sessionFor(c).block(pid(c), await body(c), key(c))],
  ["post", "/contacts/:id/enrichment/unblock", (c) => sessionFor(c).unblock(pid(c), key(c))],
  ["post", "/contacts/:id/region", (c) => sessionFor(c).attestRegion(pid(c), key(c))],
]);

export const outreachRoutes = (session: (c: AppContext) => ReturnType<typeof createOutreachSession>) => routes([
  ["get", "/campaigns", (c) => session(c).listCampaigns()],
  ["post", "/campaigns", async (c) => session(c).createCampaign(await body(c), key(c)), 201],
  ["get", "/campaigns/:id", (c) => session(c).getCampaign(pid(c))],
  ["post", "/campaigns/:id/prospects", async (c) => session(c).importProspects(pid(c), await body(c), key(c))],
  ["get", "/campaigns/:id/prospects", (c) => session(c).listProspects(pid(c), c.req.query())],
  ["post", "/campaigns/:id/activation", (c) => session(c).requestActivation(pid(c), key(c)), 201],
  ["post", "/campaigns/:id/pause", (c) => session(c).pauseCampaign(pid(c), key(c))],
  ["post", "/prospects/:id/stop", (c) => session(c).stopProspect(pid(c), key(c))],
  ["get", "/mailboxes", (c) => session(c).listMailboxes()],
]);

/** data-export.md EX-4, EX-6. */
export const exportRoutes = (session: (c: AppContext) => ExportSession) => routes([
  ["post", "/", (c) => session(c).start(key(c)), 201],
  ["get", "/:id/files/:file", (c) => session(c).readFile(pid(c), pid(c, "file"), c.req.query())],
], noStoreApp());

export const shopifyClaimsRoutes = (session: (c: AppContext) => ReturnType<typeof createShopifyClaimsSession>) => routes([
  ["post", "/", (c) => session(c).start(c.var.signal), 201],
  ["get", "/current", (c) => session(c).status(c.var.signal)],
  ["post", "/:id/confirm", (c) => session(c).confirm(pid(c), c.var.signal)],
  ["delete", "/:id", (c) => session(c).cancel(pid(c), c.var.signal)],
], noStoreApp());

const parseOptJson = (c: AppContext, text: string): unknown => {
  if (!/^application\/json\b/i.test(c.req.header("Content-Type") ?? "")) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};

// H-15/H-16: `/automation/v1/sites` (401 tag -> 413 bytes -> 429 dual bucket -> 401 row -> scope/site -> body).
export const automationSiteRoutes = (config: AutomationSitesRouteConfig, requestEdge: (c: AppContext) => EdgeDependencies) =>
  mountSiteRoutes(noStoreApp(), "siteId", async (c, mode, fn) => {
    const edge = requestEdge(c), inbound = createAutomationInbound(edge, config);
    const ref = inbound.verifyTag(c.req.header("Authorization"));
    const bytes = await readStreamBytes(c.req.raw, mode === "blob" ? BLOB_LIMIT_BYTES : 64 * 1024);
    if (bytes === null) return c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413);
    const limited = await takeTokenLimit(c, config.limiter, edge, "sites", ref, SITES_MINUTE_LIMIT, SITES_HOUR_LIMIT);
    if (limited) return limited;
    const session = createAutomationSites(edge).forToken(await inbound.principalFor(ref));
    const parsed = mode === "none" ? undefined : mode === "json" ? parseOptJson(c, new TextDecoder().decode(bytes)) : bytes;
    const { value, status = 200 } = await fn(session, pid(c, "siteId"), parsed);
    return c.json(value, status);
  });
