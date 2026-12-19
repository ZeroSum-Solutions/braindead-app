import type { createOutreachSession } from "@zs/core";
import { idempotencyKey as key, jsonBody as body, pid, routes, type AppContext } from "./request.js";

export const outreachRoutes = (session: (c: AppContext) => ReturnType<typeof createOutreachSession>) => routes([
  ["get", "/campaigns", (c) => session(c).listCampaigns()],
  ["post", "/campaigns", async (c) => session(c).createCampaign(await body(c), key(c)), 201],
  ["get", "/campaigns/:id", (c) => session(c).getCampaign(pid(c))],
  ["post", "/campaigns/:id/prospects", async (c) => session(c).importProspects(pid(c), await body(c), key(c))],
  ["get", "/campaigns/:id/prospects", (c) => session(c).listProspects(pid(c), c.req.query())],
  ["post", "/campaigns/:id/activation", (c) => session(c).requestActivation(pid(c), key(c)), 201],
  ["post", "/campaigns/:id/pause", (c) => session(c).pauseCampaign(pid(c), key(c))],
  ["post", "/prospects/:id/stop", (c) => session(c).stopProspect(pid(c), key(c))],
  ["get", "/mailboxes", (c) => session(c).listMailboxes()],
]);
