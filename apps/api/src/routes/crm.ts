import { idempotencyKey as key, jsonBody as body, makeApp, pid, routes } from "./request.js";

export const crmRoutes = routes([
  ["get", "/contacts", (c) => c.var.session.listContacts(c.req.query())],
  ["get", "/contacts/:id", (c) => c.var.session.getContact(pid(c))],
  ["get", "/pipelines", async (c) => ({ items: await c.var.session.listPipelines() })],
  ["post", "/pipelines/:id/stages", async (c) => c.var.session.createStage(pid(c), await body(c), key(c)), 201],
  ["post", "/pipelines/:id/stages/order", async (c) => c.var.session.reorderStages(pid(c), await body(c), key(c))],
  ["post", "/stages/:id/rename", async (c) => c.var.session.renameStage(pid(c), await body(c), key(c))],
  ["post", "/stages/:id/archive", async (c) => c.var.session.archiveStage(pid(c), await body(c), key(c))],
  ["post", "/stages/:id/restore", (c) => c.var.session.restoreStage(pid(c), key(c))],
  ["get", "/deals", (c) => c.var.session.listDeals(c.req.query())],
  ["post", "/deals", async (c) => c.var.session.createDeal(await body(c), key(c)), 201],
  ["post", "/deals/:id/stage", async (c) => c.var.session.moveDealStage(pid(c), await body(c), key(c))],
  ["post", "/deals/:id/details", async (c) => c.var.session.setDealDetails(pid(c), await body(c), key(c))],
], makeApp((a) => a.post("/contacts", async (c) => {
  const out = await c.var.session.upsertContact(await body(c), key(c));
  return c.json(out, out.result.created ? 201 : 200);
})));
