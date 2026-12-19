import type { FollowUpAgent, TemplateSession, TemplatedAgents } from "@zs/core";
import { idempotencyKey as key, jsonBody as body, pid, routes, type AppContext, type RouteDef } from "./request.js";

export interface TemplateRouteFactories {
  readonly session: (c: AppContext) => TemplateSession;
  readonly agents: (c: AppContext) => TemplatedAgents;
}

export const followUpRoutes = (agentFor?: (c: AppContext) => FollowUpAgent) => routes([
  ["get", "/", (c) => c.var.session.getFollowUpStatus()],
  ["put", "/settings", async (c) => c.var.session.updateFollowUpSettings(await body(c), key(c))],
  ["post", "/kill", async (c) => c.var.session.killFollowUp(await body(c), key(c))],
  ["post", "/resume", async (c) => c.var.session.resumeFollowUp(await body(c), key(c))],
  ["get", "/runs", (c) => c.var.session.listFollowUpRuns(c.req.query())],
  ["get", "/runs/:id", (c) => c.var.session.getFollowUpRun(pid(c))],
  ...(agentFor ? ([["post", "/runs", async (c) => agentFor(c).runForMember(c.var.session.principal, await body(c), key(c)), 201]] satisfies RouteDef[]) : []),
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
    ["post", "/:agentKind/kill", async (c) => c.var.session.killAgentKind(k(c), await body(c), key(c))],
    ["post", "/:agentKind/resume", async (c) => c.var.session.resumeAgentKind(k(c), await body(c), key(c))],
    ...extra,
  ]);
}
