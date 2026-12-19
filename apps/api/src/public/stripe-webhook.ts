// Stripe webhook route (stripe.md S-3). Only verifies and records events; billing worker moves money.
import { Hono, type Context } from "hono";
import { apiErrorBody, recordStripeEvent, verifyStripeWebhook, type EdgeDependencies, type StripeWebhookSecrets } from "@zs/core";
import type { AppEnv } from "../app.js";
import { limitBody } from "./http.js";

export const STRIPE_WEBHOOK_BODY_LIMIT = 256 * 1024;
export interface StripeWebhookConfig {
  readonly secrets: StripeWebhookSecrets;
  readonly livemode: boolean;
  readonly report?: (event: {
    readonly id: string; readonly type: string; readonly outcome: "stored" | "duplicate" | "other_mode";
  }) => void;
}

export function stripeWebhookRoutes(
  edge: EdgeDependencies,
  config: StripeWebhookConfig,
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  return new Hono<AppEnv>().use("/webhooks/stripe", limitBody(STRIPE_WEBHOOK_BODY_LIMIT)).post("/webhooks/stripe", async (c) => {
    const now = edge.clock.now();
    const verified = verifyStripeWebhook({
      secrets: config.secrets, header: c.req.header("stripe-signature"), body: new Uint8Array(await c.req.arrayBuffer()), now,
    });
    if (!verified.ok)
      return verified.reason === "bad_event"
        ? c.json(apiErrorBody("ValidationFailed", "Invalid webhook payload"), 400)
        : c.json(apiErrorBody("Unauthorized", "Invalid webhook signature"), 401);
    const { event } = verified;
    if (event.livemode !== config.livemode) {
      config.report?.({ id: event.id, type: event.type, outcome: "other_mode" });
      return c.json({ received: true, stored: false }, 200);
    }
    const { stored } = await recordStripeEvent(requestEdge(c).db, { event, payload: verified.payload, now });
    config.report?.({ id: event.id, type: event.type, outcome: stored ? "stored" : "duplicate" });
    return c.json({ received: true, stored }, 200);
  });
}
