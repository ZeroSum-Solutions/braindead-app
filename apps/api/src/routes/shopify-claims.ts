import type { createShopifyClaimsSession } from "@zs/core";
import { makeApp, noStore, pid, routes, type AppContext } from "./request.js";

export const shopifyClaimsRoutes = (session: (c: AppContext) => ReturnType<typeof createShopifyClaimsSession>) => routes([
  ["post", "/", (c) => session(c).start(c.var.signal), 201],
  ["get", "/current", (c) => session(c).status(c.var.signal)],
  ["post", "/:id/confirm", (c) => session(c).confirm(pid(c), c.var.signal)],
  ["delete", "/:id", (c) => session(c).cancel(pid(c), c.var.signal)],
], makeApp((a) => a.use("*", noStore)));
