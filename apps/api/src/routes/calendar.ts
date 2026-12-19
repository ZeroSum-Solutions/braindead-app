import { PENDING_GRANT_HEADER } from "@zs/contracts";
import { idempotencyKey as key, jsonBody as body, makeApp, noStore, pid, routes } from "./request.js";

export const calendarRoutes = routes([
  ["get", "/calendar/connections", (c) => c.var.session.listCalendarConnections()],
  ["post", "/calendar/google/connect", async (c) => c.var.session.startGoogleConnect(await body(c), key(c))],
  ["get", "/calendar/google/pending", (c) => c.var.session.pendingGoogleConnect(c.req.header(PENDING_GRANT_HEADER))],
  ["post", "/calendar/google/confirm", async (c) => c.var.session.confirmGoogleConnect(c.req.header(PENDING_GRANT_HEADER), await body(c))],
  ["post", "/calendar/connections/:id/disconnect", (c) => c.var.session.disconnectCalendar(pid(c), key(c))],
], makeApp((a) => a.use("/calendar/google/connect", noStore).use("/calendar/google/pending", noStore)));
