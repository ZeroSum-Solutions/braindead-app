// Activepieces inbound proposal API (activepieces.md W-9..W-13).
import { Hono, type Context } from "hono";
import { createAutomationInbound, type AutomationKeySecrets, type EdgeDependencies } from "@zs/core";
import type { AppEnv } from "../app.js";
import { idempotencyKey, jsonBody } from "../routes/request.js";
import { limitBody, noStore } from "./http.js";

export const ACTIVEPIECES_INBOUND_PREFIX = "/integrations/activepieces/v1";

export function activepiecesInboundRoutes(
  config: { readonly keySecrets: AutomationKeySecrets },
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  const inbound = (c: Context<AppEnv>) => createAutomationInbound(requestEdge(c), config);
  const auth = (c: Context<AppEnv>) => inbound(c).authenticate(c.req.header("Authorization"));
  return new Hono<AppEnv>().use("*", limitBody(64 * 1024)).use("*", noStore)
    .get("/me", async (c) => c.json(await inbound(c).whoAmI(await auth(c))))
    .post("/proposals", async (c) => {
      const caller = await auth(c);
      return c.json(await inbound(c).propose(caller, await jsonBody(c), idempotencyKey(c)), 201);
    })
    .get("/proposals/:id", async (c) => {
      const caller = await auth(c);
      return c.json(await inbound(c).getProposal(caller, c.req.param("id")));
    });
}
