import { idempotencyKey as key, jsonBody as body, pid, routes } from "./request.js";

export const intakeRoutes = routes([
  ["get", "/items", (c) => c.var.session.listIntakeItems(c.req.query())],
  ["post", "/items/:id/link", async (c) => c.var.session.linkIntakeItem(pid(c), await body(c), key(c))],
  ["post", "/items/:id/reject", async (c) => c.var.session.rejectIntakeItem(pid(c), await body(c), key(c))],
]);
