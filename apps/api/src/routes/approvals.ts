import { idempotencyKey as key, jsonBody as body, pid, routes } from "./request.js";

export const approvalRoutes = routes([
  ["get", "/", (c) => c.var.session.listApprovals(c.req.query())],
  ["post", "/", async (c) => c.var.session.requestApproval(await body(c), key(c)), 201],
  ["get", "/:id", (c) => c.var.session.getApproval(pid(c))],
  ["post", "/:id/approve", async (c) => c.var.session.approveApproval(pid(c), await body(c), key(c))],
  ["post", "/:id/reject", async (c) => c.var.session.rejectApproval(pid(c), await body(c), key(c))],
  ["post", "/:id/revoke", async (c) => c.var.session.revokeApproval(pid(c), await body(c), key(c))],
]);
