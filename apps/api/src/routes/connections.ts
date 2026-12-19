import { CONNECT_ATTEMPT_HEADER, CONNECT_GRANT_HEADER } from "@zs/contracts";
import type { createConnectionsSession } from "@zs/core";
import { deferredJsonBody, idempotencyKey as key, makeApp, noStore, pid, routes, type AppContext } from "./request.js";

// C-4/C-5/C-13: deferredJsonBody ensures callers without `integrations` receive 403 before 400.
export const connectionsRoutes = (session: (c: AppContext) => ReturnType<typeof createConnectionsSession>) => routes([
  ["get", "/", (c) => session(c).list()],
  ["get", "/pending", (c) => session(c).pending(c.req.header(CONNECT_GRANT_HEADER))],
  ["post", "/confirm", async (c) => session(c).confirm(c.req.header(CONNECT_GRANT_HEADER), await deferredJsonBody(c))],
  ["delete", "/pending", (c) => session(c).cancel(
    { grant: c.req.header(CONNECT_GRANT_HEADER), attempt: c.req.header(CONNECT_ATTEMPT_HEADER) }, c.var.signal)],
  ["post", "/:id/disconnect", (c) => session(c).disconnect(pid(c), key(c), c.var.signal)],
], makeApp((a) => a.use("*", noStore).post("/:toolkit/connect", async (c) => {
  const { authorizeUrl, attempt } = await session(c).start(pid(c, "toolkit"), await deferredJsonBody(c), c.var.signal);
  c.header(CONNECT_ATTEMPT_HEADER, attempt);
  return c.json({ authorizeUrl }, 200);
})));
