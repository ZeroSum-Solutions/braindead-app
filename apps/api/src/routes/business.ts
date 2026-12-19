import { idempotencyKey as key, jsonBody as body, routes } from "./request.js";

export const businessRoutes = routes([
  ["get", "/business", (c) => c.var.session.getBusiness()],
  ["put", "/business", async (c) => c.var.session.updateBusiness(await body(c), key(c))],
]);
