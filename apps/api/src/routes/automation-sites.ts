// H-15/H-16: `/automation/v1/sites` (401 tag -> 413 bytes -> 429 dual bucket -> 401 row -> scope/site -> body).
import { SITE_BLOB_MAX_BYTES } from "@zs/contracts";
import { apiErrorBody, createAutomationInbound, createAutomationSites, type AutomationKeySecrets, type EdgeDependencies } from "@zs/core";
import { takeTokenLimit } from "../mcp/routes.js";
import type { RateLimit, RateLimiter } from "../public/limiter.js";
import { idempotencyKey as key, makeApp, noStore, pid, readStreamBytes, type AppContext } from "./request.js";

export const AUTOMATION_SITES_PREFIX = "/automation/v1/sites", BLOB_LIMIT_BYTES = SITE_BLOB_MAX_BYTES;
export const SITES_MINUTE_LIMIT: RateLimit = { limit: 30, windowMs: 60_000 };
export const SITES_HOUR_LIMIT: RateLimit = { limit: 300, windowMs: 3_600_000 };
export interface AutomationSitesRouteConfig { readonly keySecrets: AutomationKeySecrets; readonly limiter: RateLimiter }
type BodyMode = "none" | "json" | { readonly bytes: number };
type Session = ReturnType<ReturnType<typeof createAutomationSites>["forToken"]>;
type Handler = (s: Session, c: AppContext, body: unknown) => Promise<{ value: unknown; status?: 200 | 201 }>;

const parseJson = (c: AppContext, text: string): unknown => {
  if (!/^application\/json\b/i.test(c.req.header("Content-Type") ?? "")) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};

export function automationSiteRoutes(config: AutomationSitesRouteConfig, requestEdge: (c: AppContext) => EdgeDependencies) {
  const guarded = (mode: BodyMode, run: Handler) => async (c: AppContext) => {
    const edge = requestEdge(c), inbound = createAutomationInbound(edge, config);
    const ref = inbound.verifyTag(c.req.header("Authorization"));
    const bytes = await readStreamBytes(c.req.raw, typeof mode === "object" ? mode.bytes : 64 * 1024);
    if (bytes === null) return c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413);
    const limited = await takeTokenLimit(c, config.limiter, edge, "sites", ref, SITES_MINUTE_LIMIT, SITES_HOUR_LIMIT);
    if (limited) return limited;
    const session = createAutomationSites(edge).forToken(await inbound.principalFor(ref));
    const body = mode === "none" ? undefined : mode === "json" ? parseJson(c, new TextDecoder().decode(bytes)) : bytes;
    const { value, status = 200 } = await run(session, c, body);
    return c.json(value, status);
  };
  const defs: readonly ["get" | "post" | "put", string, BodyMode, Handler][] = [
    ["get", "/:siteId", "none", async (s, c) => ({ value: await s.getSite(pid(c, "siteId")) })],
    ["post", "/:siteId/preview", "json", async (s, c, b) => ({ value: await s.previewSite(pid(c, "siteId"), b) })],
    ["get", "/:siteId/releases", "none", async (s, c) => ({ value: await s.listSiteReleases(pid(c, "siteId")) })],
    ["post", "/:siteId/releases", "json", async (s, c, b) => ({ value: await s.publishSite(pid(c, "siteId"), b, key(c)), status: 201 })],
    ["get", "/:siteId/releases/:releaseId", "none", async (s, c) => ({ value: await s.getSiteRelease(pid(c, "siteId"), pid(c, "releaseId")) })],
    ["post", "/:siteId/releases/:releaseId/activate", "json", async (s, c, b) =>
      ({ value: await s.activateSiteRelease(pid(c, "siteId"), pid(c, "releaseId"), b, key(c)) })],
    ["post", "/:siteId/sync", "none", async (s, c) => ({ value: await s.syncSite(pid(c, "siteId")) })],
    ["put", "/:siteId/blobs/:sha256", { bytes: BLOB_LIMIT_BYTES }, async (s, c, b) => {
      const blob = await s.putSiteBlob(pid(c, "siteId"), pid(c, "sha256"), b as Uint8Array);
      return { value: blob, status: blob.created ? 201 : 200 };
    }],
  ];
  const app = makeApp((a) => a.use("*", noStore));
  for (const [m, p, mode, fn] of defs) app[m](p, guarded(mode, fn));
  return app;
}
