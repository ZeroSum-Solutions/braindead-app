// Resend bounce/complaint webhook (resend.md R-7, R-8).
import { Hono, type Context } from "hono";
import {
  apiErrorBody, createEmailFeedbackSession, resendEmailEventSchema, RESEND_SUPPRESSION_EVENT_TYPES,
  retryableAsUnavailable, type EdgeDependencies, type EmailFeedbackOutcome, type ResendWebhookSecrets,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import { limitBody, verifySvixResend } from "./http.js";

export const RESEND_WEBHOOK_BODY_LIMIT = 256 * 1024;
export interface ResendWebhookConfig {
  readonly secrets: ResendWebhookSecrets;
  readonly providerName?: string;
  readonly report?: (event: { readonly id: string; readonly type: string; readonly outcome: EmailFeedbackOutcome }) => void;
}
const retryable = (error: unknown): never => { throw retryableAsUnavailable(error); };

export function resendWebhookRoutes(
  edge: EdgeDependencies,
  config: ResendWebhookConfig,
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  return new Hono<AppEnv>().use("/webhooks/resend", limitBody(RESEND_WEBHOOK_BODY_LIMIT)).post("/webhooks/resend", async (c) => {
    const verified = verifySvixResend(c, config.secrets, new Uint8Array(await c.req.arrayBuffer()), edge.clock.now());
    if (!verified.ok) return verified.response;
    const event = resendEmailEventSchema.safeParse(verified.payload);
    if (!event.success) {
      const type = typeof (verified.payload as { type?: unknown } | null)?.type === "string"
        ? (verified.payload as { type: string }).type.slice(0, 100) : "";
      if (RESEND_SUPPRESSION_EVENT_TYPES.has(type)) {
        config.report?.({ id: verified.id, type, outcome: { handled: false, reason: "malformed_event" } });
        return c.json(apiErrorBody("ValidationFailed", "Unreadable suppression event"), 400);
      }
      return c.json({ handled: false, reason: "unread_event" }, 200);
    }
    const session = createEmailFeedbackSession(
      requestEdge(c), config.providerName === undefined ? {} : { providerName: config.providerName },
    );
    const outcome = await session.receive(verified.id, event.data).catch(retryable);
    config.report?.({ id: verified.id, type: event.data.type, outcome });
    return c.json(outcome.handled ? { handled: true } : { handled: false, reason: outcome.reason }, 200);
  });
}
