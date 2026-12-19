// Google Calendar OAuth callback and push webhook (google-calendar.md G-2, G-8).
import type { KeyObject } from "node:crypto";
import { CONNECT_BROWSER_KEY_HEADER, PENDING_GRANT_HEADER } from "@zs/contracts";
import { Hono, type Context } from "hono";
import {
  apiErrorBody, createOAuthCallbackSession, recordCalendarPush, verifyChannelToken,
  type EdgeDependencies, type GoogleClient, type OAuthCallbackReason, type OAuthStateSecrets,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import { CALLBACK_HEADERS, callbackRedirect, limitBody } from "./http.js";

export const GOOGLE_WEBHOOK_BODY_LIMIT = 4 * 1024;
export interface GoogleCalendarConfig {
  readonly google: GoogleClient;
  readonly stateSecrets: OAuthStateSecrets;
  readonly tokenPublicKey: KeyObject;
  readonly returnUrl: string;
  readonly channelSecret: string;
  readonly report?: (event:
    | { readonly route: "callback"; readonly outcome: "connected" | "staged" | "bad_state" | OAuthCallbackReason }
    | { readonly route: "webhook"; readonly outcome: "stored" | "duplicate" }) => void;
}

export function googleCalendarRoutes(config: GoogleCalendarConfig, requestEdge: (c: Context<AppEnv>) => EdgeDependencies) {
  return new Hono<AppEnv>()
    .get("/oauth/google/callback", async (c) => {
      const outcome = await createOAuthCallbackSession(requestEdge(c)).complete({
        state: c.req.query("state"), code: c.req.query("code"), error: c.req.query("error"),
        browserKey: c.req.header(CONNECT_BROWSER_KEY_HEADER),
      }, c.var.signal);
      if (!outcome.ok) {
        config.report?.({ route: "callback", outcome: "bad_state" });
        return c.json(apiErrorBody("ValidationFailed", "Invalid OAuth state"), 400, CALLBACK_HEADERS);
      }
      if (outcome.connected) {
        config.report?.({ route: "callback", outcome: "connected" });
        return callbackRedirect(c, config.returnUrl, { calendar: "connected" });
      }
      if ("pendingGrant" in outcome) {
        config.report?.({ route: "callback", outcome: "staged" });
        return callbackRedirect(c, config.returnUrl, { calendar: "confirm" }, [PENDING_GRANT_HEADER, outcome.pendingGrant]);
      }
      config.report?.({ route: "callback", outcome: outcome.reason });
      return callbackRedirect(c, config.returnUrl, { calendar: "error", reason: outcome.reason });
    })
    .use("/webhooks/google/calendar", limitBody(GOOGLE_WEBHOOK_BODY_LIMIT))
    .post("/webhooks/google/calendar", async (c) => {
      const channelId = (c.req.header("x-goog-channel-id") ?? "").toLowerCase();
      if (!verifyChannelToken(config.channelSecret, channelId, c.req.header("x-goog-channel-token")))
        return c.json(apiErrorBody("Unauthorized", "Invalid channel token"), 401);
      const messageNumber = c.req.header("x-goog-message-number") ?? "";
      const resourceState = c.req.header("x-goog-resource-state") ?? "";
      if (!/^\d{1,18}$/.test(messageNumber) || !/^[a-z_]{1,40}$/.test(resourceState))
        return c.json(apiErrorBody("ValidationFailed", "Invalid push notification"), 400);
      const { stored } = await recordCalendarPush(requestEdge(c).db, {
        channelId, messageNumber, resourceState, now: requestEdge(c).clock.now(),
      });
      config.report?.({ route: "webhook", outcome: stored ? "stored" : "duplicate" });
      return c.json({ received: true, stored }, 200);
    });
}
