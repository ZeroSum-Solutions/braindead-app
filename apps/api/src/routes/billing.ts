import { idempotencyKey as key, jsonBody as body, routes } from "./request.js";

export const billingRoutes = routes([
  ["get", "/wallet", (c) => c.var.session.getWallet()],
  ["get", "/wallet/top-ups", (c) => c.var.session.listTopUps()],
  ["post", "/wallet/top-ups", async (c) => c.var.session.createTopUp(await body(c), key(c), c.var.signal), 201],
  ["get", "/billing/plan", (c) => c.var.session.getBillingPlan({
    features: c.req.query("features") === "1", freeTier: c.req.query("free") === "1",
  })],
  ["post", "/billing/plan/checkout", async (c) => c.var.session.startPlanCheckout(await body(c), key(c), c.var.signal), 201],
  ["post", "/billing/portal", (c) => c.var.session.openBillingPortal(c.var.signal)],
]);
