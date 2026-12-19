import { createAutomationAdmin, type AutomationEdgeConfig, type EdgeDependencies } from "@zs/core";
import { idempotencyKey as key, jsonBody as body, makeApp, noStore, pid, routes, type AppContext } from "./request.js";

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
  ], makeApp((a) => a.use("*", noStore)));
}
