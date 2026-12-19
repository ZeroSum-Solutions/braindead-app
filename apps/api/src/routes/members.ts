import { idempotencyKey as key, jsonBody as body, pid, routes } from "./request.js";

export const memberRoutes = routes([
  ["get", "/me", (c) => c.var.session.me({ profile: c.req.query("include") === "profile" })],
  ["get", "/members", (c) => c.var.session.listMembers()],
  ["post", "/members", async (c) => c.var.session.inviteMember(await body(c), key(c)), 201],
  ["post", "/members/:id/role", async (c) => c.var.session.changeMemberRole(pid(c), await body(c), key(c))],
  ["delete", "/members/:id", (c) => c.var.session.removeMember(pid(c), key(c))],
]);
