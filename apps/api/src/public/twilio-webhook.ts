// Twilio SMS status, inbound text, and voice webhooks (twilio.md T-6, T-8, T-10, T-14).
import { callSidSchema } from "@zs/contracts";
import { Hono, type Context } from "hono";
import {
  apiErrorBody, createSmsStatusSession, createTwilioInboundSession, createVoiceSession, formFields, parseTwilioForm,
  retryableAsUnavailable, TWILIO_WEBHOOK_BODY_LIMIT, trimTrailingSlashes, twiml, twilioInboundSchema,
  twilioStatusCallbackSchema, verifyTwilioSignature,
  type EdgeDependencies, type InboundTextOutcome, type KeywordReplies, type SmsStatusOutcome, type TwilioAuthTokens,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import { limitBody } from "./http.js";
import { createMemoryRateLimiter, type RateLimiter } from "./limiter.js";

export interface TwilioWebhookConfig {
  readonly tokens: TwilioAuthTokens; readonly accountSid: string; readonly webhookBaseUrl: string;
  readonly keywordReplies?: KeywordReplies; readonly providerName?: string; readonly limiter?: RateLimiter;
  readonly report?: (event:
    | { readonly kind: "status"; readonly messageSid: string; readonly outcome: SmsStatusOutcome }
    | { readonly kind: "inbound"; readonly messageSid: string; readonly outcome: InboundTextOutcome }) => void;
}
const retryable = (e: unknown): never => { throw retryableAsUnavailable(e); };
const xml = (c: Context<AppEnv>, body: string) => c.body(body, 200, { "Content-Type": "text/xml; charset=utf-8" });

export function twilioWebhookRoutes(
  edge: EdgeDependencies, config: TwilioWebhookConfig, requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  const base = trimTrailingSlashes(config.webhookBaseUrl);
  const limiter = config.limiter ?? createMemoryRateLimiter(edge.clock);
  const voiceLimiter = { take: (ch: Parameters<RateLimiter["take"]>[0]) => limiter.take(ch) };
  const tenantOf = (c: Context<AppEnv>) => c.req.param("tenantId") ?? "";
  const voiceSession = (c: Context<AppEnv>) => createVoiceSession(requestEdge(c), { webhookBaseUrl: base, limiter: voiceLimiter });

  const withVerified = (handler: (c: Context<AppEnv>, f: Record<string, string>) => Promise<Response>) => async (c: Context<AppEnv>) => {
    const params = parseTwilioForm(new Uint8Array(await c.req.arrayBuffer()));
    const url = new URL(c.req.url);
    const sigOk = params && verifyTwilioSignature({
      tokens: config.tokens, url: `${base}${url.pathname}${url.search}`, params, signature: c.req.header("x-twilio-signature"),
    });
    const fields = sigOk ? formFields(params) : null;
    if (!fields || fields.AccountSid !== config.accountSid)
      return c.json(apiErrorBody("Unauthorized", "Invalid webhook signature"), 401);
    return handler(c, fields);
  };
  const voice = (answer: (c: Context<AppEnv>, f: Record<string, string>) => Promise<string>) => withVerified(async (c, f) => {
    if (!callSidSchema.safeParse(f.CallSid).success) return c.json(apiErrorBody("ValidationFailed", "Invalid CallSid"), 400);
    return xml(c, await answer(c, f).catch(retryable));
  });

  return new Hono<AppEnv>().use("/webhooks/twilio/*", limitBody(TWILIO_WEBHOOK_BODY_LIMIT))
    .post("/webhooks/twilio/status/:tenantId/:deliveryId", withVerified(async (c, fields) => {
      const cb = twilioStatusCallbackSchema.safeParse(fields);
      if (!cb.success) return c.json({ handled: false, reason: "unread_callback" }, 200);
      const s = createSmsStatusSession(requestEdge(c), config.providerName === undefined ? {} : { providerName: config.providerName });
      const out = await s.receive(tenantOf(c), c.req.param("deliveryId") ?? "", cb.data).catch(retryable);
      config.report?.({ kind: "status", messageSid: cb.data.MessageSid, outcome: out });
      return c.json(out.handled ? { handled: true } : { handled: false, reason: out.reason }, 200);
    }))
    .post("/webhooks/twilio/inbound/:tenantId", withVerified(async (c, fields) => {
      const msg = twilioInboundSchema.safeParse(fields);
      if (!msg.success) return xml(c, twiml(null));
      const s = createTwilioInboundSession(
        requestEdge(c), config.keywordReplies === undefined ? {} : { keywordReplies: config.keywordReplies },
      );
      const out = await s.receive(tenantOf(c), msg.data).catch(retryable);
      config.report?.({ kind: "inbound", messageSid: msg.data.MessageSid, outcome: out });
      return xml(c, twiml(out.handled ? out.reply : null));
    }))
    .post("/webhooks/twilio/voice/:tenantId", voice((c, f) =>
      voiceSession(c).incoming(tenantOf(c), { CallSid: f.CallSid!, From: f.From ?? "", To: f.To ?? "" })))
    .post("/webhooks/twilio/voice/:tenantId/dial", voice((c, f) =>
      voiceSession(c).dial(tenantOf(c), { CallSid: f.CallSid!, DialCallStatus: f.DialCallStatus ?? "" })))
    .post("/webhooks/twilio/voice/:tenantId/gather", voice((c, f) =>
      voiceSession(c).gather(tenantOf(c), { CallSid: f.CallSid!, Digits: f.Digits }, c.req.query("v"))))
    .post("/webhooks/twilio/voice/:tenantId/recording", voice((c, f) => voiceSession(c).recording(tenantOf(c), {
      CallSid: f.CallSid!, RecordingSid: f.RecordingSid, RecordingStatus: f.RecordingStatus, RecordingDuration: f.RecordingDuration,
    }, c.req.query("step"))));
}
