import { idempotencyKey as key, jsonBody as body, makeApp, pid, routes } from "./request.js";

export const setupRoutes = routes([
  ["get", "/", (c) => c.var.session.getSetup()],
  ["post", "/booking-pages/:id/published", async (c) => c.var.session.setBookingPagePublished(pid(c), await body(c), key(c))],
], makeApp((a) => a.post("/apply", async (c) => {
  const applied = await c.var.session.applyTemplate(await body(c));
  return c.json(applied, applied.replayed ? 200 : 201);
})));
