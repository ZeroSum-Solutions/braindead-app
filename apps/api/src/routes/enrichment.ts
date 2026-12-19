import type { EnrichmentSession } from "@zs/core";
import { idempotencyKey as key, jsonBody as body, pid, routes, type AppContext } from "./request.js";

export const enrichmentRoutes = (sessionFor: (c: AppContext) => EnrichmentSession) => routes([
  ["post", "/enrichment/requests", async (c) => sessionFor(c).requestEnrichment(await body(c), key(c)), 201],
  ["get", "/enrichment/proposals", (c) => sessionFor(c).listProposals()],
  ["get", "/enrichment/requests/:id", (c) => sessionFor(c).getRequest(pid(c))],
  ["get", "/contacts/:id/enrichment", (c) => sessionFor(c).getContactEnrichment(pid(c))],
  ["post", "/contacts/:id/enrichment/block", async (c) => sessionFor(c).block(pid(c), await body(c), key(c))],
  ["post", "/contacts/:id/enrichment/unblock", (c) => sessionFor(c).unblock(pid(c), key(c))],
  ["post", "/contacts/:id/region", (c) => sessionFor(c).attestRegion(pid(c), key(c))],
]);
