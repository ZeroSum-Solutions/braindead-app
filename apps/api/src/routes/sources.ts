import { idempotencyKey as key, jsonBody as body, routes } from "./request.js";

export const sourceRoutes = routes([
  ["get", "/", (c) => c.var.session.listSources(c.req.query())],
  ["post", "/", async (c) => c.var.session.observeSource(await body(c), key(c))],
]);
