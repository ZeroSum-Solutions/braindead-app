// Resend inbound email webhook (inbound-email.md IE-3, IE-4, IE-8).
import { Hono, type Context } from "hono";
import {
  apiErrorBody, createInboundEmailSession, DatabaseUnavailable, INBOUND_EMAIL_EVENT_TYPE,
  inboundEmailEventSchema, retryableAsUnavailable, type EdgeDependencies, type InboundEmailOutcome, type ResendWebhookSecrets,
} from "@zs/core";
import { INBOUND_WEBHOOK_MAX_BYTES, providerEmailIdSchema } from "@zs/contracts";
import type { AppEnv } from "../app.js";
import { readBodyBytes } from "../mcp/routes.js";
import { TRANSIENT_SQLSTATES, verifySvixResend } from "./http.js";

export const RESEND_INBOUND_WEBHOOK_PATH = "/webhooks/resend/inbound";
export interface ResendInboundWebhookConfig {
  readonly secrets: ResendWebhookSecrets;
  readonly domain: string;
  readonly report?: (event: {
    readonly id: string;
    readonly emailId: string | null;
    readonly outcome: InboundEmailOutcome | { readonly handled: false; readonly reason: "unavailable" | "failed" };
  }) => void;
}

const emailIdOf = (payload: unknown): string | null => {
  const id = (payload as { data?: { email_id?: unknown } } | null)?.data?.email_id;
  return typeof id === "string" && providerEmailIdSchema.safeParse(id).success ? id : null;
};

export function resendInboundWebhookRoutes(
  edge: EdgeDependencies,
  config: ResendInboundWebhookConfig,
  requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  return new Hono<AppEnv>().post(RESEND_INBOUND_WEBHOOK_PATH, async (c) => {
    const body = await readBodyBytes(c.req.raw, INBOUND_WEBHOOK_MAX_BYTES);
    if (body === null) return c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413);
    const verified = verifySvixResend(c, config.secrets, body, edge.clock.now());
    if (!verified.ok) return verified.response;
    if ((verified.payload as { type?: unknown } | null)?.type !== INBOUND_EMAIL_EVENT_TYPE)
      return c.json({ handled: false, reason: "unread_event" }, 200);
    const emailId = emailIdOf(verified.payload);
    const event = inboundEmailEventSchema.safeParse(verified.payload);
    if (!event.success) {
      config.report?.({ id: verified.id, emailId, outcome: { handled: false, reason: "malformed_event" } });
      return c.json(apiErrorBody("ValidationFailed", "Unreadable email.received event"), 400);
    }
    let outcome: InboundEmailOutcome;
    try {
      outcome = await createInboundEmailSession(requestEdge(c), { domain: config.domain }).receive(event.data);
    } catch (error) {
      const busy = retryableAsUnavailable(error) instanceof DatabaseUnavailable
        || TRANSIENT_SQLSTATES.has(String((error as { code?: unknown } | null)?.code));
      config.report?.({ id: verified.id, emailId, outcome: { handled: false, reason: busy ? "unavailable" : "failed" } });
      if (!busy) throw new Error("Inbound email receive failed", { cause: error });
      return c.json(apiErrorBody("Unavailable", "Inbound email could not be stored; retry later"), 503);
    }
    config.report?.({ id: verified.id, emailId, outcome });
    if (!outcome.handled && outcome.reason === "malformed_event")
      return c.json(apiErrorBody("ValidationFailed", "Unreadable email.received event"), 400);
    return c.json(outcome.handled ? { handled: true } : { handled: false, reason: outcome.reason }, 200);
  });
}
