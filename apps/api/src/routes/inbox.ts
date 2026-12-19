import { idempotencyKey as key, jsonBody as body, pid, routes } from "./request.js";

// IE-24/IE-33: member inbox routes are the ONLY surface passing includeEmail: true.
const MEMBER_EMAIL = { includeEmail: true } as const;
export const inboxRoutes = routes([
  ["get", "/threads", (c) => c.var.session.listThreads(c.req.query(), MEMBER_EMAIL)],
  ["get", "/threads/:threadId", (c) => c.var.session.getThread(pid(c, "threadId"), MEMBER_EMAIL)],
  ["post", "/replies", async (c) => c.var.session.draftReply(await body(c), key(c)), 201],
  ["post", "/replies/:id/approve", async (c) => c.var.session.approveReply(pid(c), await body(c), key(c))],
  ["post", "/replies/:id/discard", async (c) => c.var.session.discardReply(pid(c), await body(c), key(c))],
]);
