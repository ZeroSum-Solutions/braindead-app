import { pid, routes } from "./request.js";

export const actionRoutes = routes([
  ["get", "/", (c) => c.var.session.listActions(c.req.query())],
  ["get", "/:id", (c) => c.var.session.getAction(pid(c))],
]);
