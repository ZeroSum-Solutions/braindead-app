// M3d/M5 delivery stop & feedback webhook sessions (delivery.md D-9, resend.md R-8, twilio.md T-6/T-8, outreach OS-18).
import * as C from "@zs/contracts";
import { qFirst, qHit } from "../common.js";
import { parseOrFail } from "../crm/rows.js";
import { resendSuppressionReason, type ResendEmailEvent } from "../delivery/resend-webhook.js";
import { recordSmsStatus } from "../delivery/sms-status.js";
import { liftSuppression, recordSmsReply, recordSuppression, smsKeyword, suppressionTargetId } from "../delivery/suppression.js";
import { TWILIO_OPTED_OUT_ERROR, type TwilioInbound, type TwilioStatusCallback } from "../delivery/twilio-webhook.js";
import { verifyUnsubscribeToken, type UnsubscribeSecrets } from "../delivery/unsubscribe.js";
import { directCommand, loadDelivery, only, parseInput, serviceActor } from "./dispatch-util.js";
import { directDispatch, type EdgeDependencies } from "./session.js";

export const unsubscribeActorId = serviceActor("public-unsubscribe"), inboundSmsActorId = serviceActor("inbound-sms");
export const emailFeedbackActorId = serviceActor("email-feedback"), smsStatusActorId = serviceActor("sms-status");
type Runner = ReturnType<typeof directDispatch>;
const suppressCmd = (
  run: Runner, tId: string, key: string, channel: C.DeliveryChannel, address: string,
  reason: "unsubscribe" | "stop" | "bounce" | "complaint" | "manual", source: string,
) => recordSuppression(directCommand(tId, key, C.SUPPRESSION_RECORD_ACTION, "suppression", suppressionTargetId(tId, channel, address),
  { channel, address, reason, source }), { dispatch: run });
const loadTagged = async (deps: EdgeDependencies, tRaw: unknown, dRaw: unknown, ch: C.DeliveryChannel, prov: string, miss: string) => {
  const t = C.uuidSchema.safeParse(tRaw), d = C.uuidSchema.safeParse(dRaw);
  if (!t.success || !d.success) return { ok: false as const, reason: miss };
  const row = await loadDelivery(deps.db, t.data, d.data, ch, prov);
  return row?.recipient_address ? { ok: true as const, tenantId: t.data, deliveryId: d.data, row }
    : { ok: false as const, reason: "unknown_delivery" };
};
export function createUnsubscribeSession(deps: EdgeDependencies, secrets: UnsubscribeSecrets) {
  /** Resolves signed token to delivery or outreach send (ignores outreach allowlist so stops stay stopped). */
  async function resolve(token: string) {
    const ref = verifyUnsubscribeToken(secrets, token);
    if (!ref) throw new C.NotFound();
    const found = await deps.db.tenant(ref.tenantId, async (tx) => {
      const d = await qFirst<{ channel: C.DeliveryChannel; recipient_address: string | null }>(tx,
        "SELECT channel,recipient_address FROM message_deliveries WHERE tenant_id=$1 AND id=$2", [ref.tenantId, ref.deliveryId]);
      if (d) return d.channel === "email" && d.recipient_address
        ? { address: d.recipient_address, source: `email:${ref.deliveryId}` } : null;
      const s = await qFirst<{ recipient_address: string }>(tx,
        "SELECT recipient_address FROM outreach_sends WHERE tenant_id=$1 AND id=$2", [ref.tenantId, ref.deliveryId]);
      return s ? { address: s.recipient_address.toLowerCase(), source: `outreach:${ref.deliveryId}` } : null;
    });
    if (!found) throw new C.NotFound();
    return { ref, ...found };
  }
  return {
    check: async (token: string): Promise<{ valid: true }> => (await resolve(token), { valid: true }),
    unsubscribe: async (token: string) => {
      const { ref, address, source } = await resolve(token);
      const run = directDispatch(deps, ref.tenantId, unsubscribeActorId(ref.tenantId), only(C.SUPPRESSION_RECORD_ACTION));
      return suppressCmd(run, ref.tenantId, `unsubscribe:${ref.deliveryId}`, "email", address, "unsubscribe", source);
    },
  };
}
export interface InboundSmsReplies { readonly stop: string; readonly start: string; readonly help: string }
export const DEFAULT_SMS_REPLIES: InboundSmsReplies = Object.freeze({
  stop: "You are unsubscribed and will get no more messages. Reply START to resubscribe.",
  start: "You are resubscribed. Reply STOP to opt out.", help: "Reply STOP to opt out. Reply START to resubscribe.",
});
export function createInboundSmsSession(
  deps: EdgeDependencies, tenant: string, replies: InboundSmsReplies | null = DEFAULT_SMS_REPLIES,
) {
  const tenantId = C.uuidSchema.parse(tenant), run = directDispatch(deps, tenantId, inboundSmsActorId(tenantId),
    only(C.SUPPRESSION_RECORD_ACTION, C.SUPPRESSION_LIFT_ACTION, C.SMS_REPLY_RECORD_ACTION));
  /** T-8: first reply per provider message stands, even if reply settings change before retry. */
  async function replyOnce(msg: C.InboundSms, targetId: string, keyword: "stop" | "start" | "help", text: string | null) {
    if (text === null) return null;
    const key = `sms-inbound:${msg.providerMessageId}:reply`;
    try {
      return (await recordSmsReply(directCommand(tenantId, key, C.SMS_REPLY_RECORD_ACTION, "suppression", targetId,
        { address: msg.from, keyword, reply: text }), { dispatch: run })).reply;
    } catch (err) {
      if (!(err instanceof C.IdempotencyConflict)) throw err;
      const stored = await deps.db.tenant(tenantId, (tx) => qFirst<{ result: unknown }>(tx,
        "SELECT result FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, key]));
      return parseOrFail(C.inboundSmsReplySchema, stored?.result).reply;
    }
  }
  return {
    async receive(body: unknown) {
      const msg = parseInput(C.inboundSmsSchema, body, "inbound message"), kw = smsKeyword(msg.body);
      if (kw === null) return { keyword: null, reply: null };
      const targetId = suppressionTargetId(tenantId, "sms", msg.from), key = `sms-inbound:${msg.providerMessageId}`;
      if (kw === "help") return { keyword: kw, reply: await replyOnce(msg, targetId, kw, replies?.help ?? null) };
      if (kw === "stop") {
        await suppressCmd(run, tenantId, key, "sms", msg.from, "stop", `sms:${msg.providerMessageId}`);
        return { keyword: kw, reply: await replyOnce(msg, targetId, kw, replies?.stop ?? null) };
      }
      const lifted = await liftSuppression(directCommand(tenantId, key, C.SUPPRESSION_LIFT_ACTION, "suppression", targetId,
        { channel: "sms", address: msg.from, reason: "stop", source: `sms:${msg.providerMessageId}` }), { dispatch: run });
      return { keyword: kw, reply: lifted.suppressed ? null : await replyOnce(msg, targetId, kw, replies?.start ?? null) };
    },
  };
}
type Unhandled = { readonly handled: false; readonly reason: string };
export type EmailFeedbackOutcome =
  | { readonly handled: true; readonly tenantId: string; readonly deliveryId: string; readonly result: C.SuppressionResult }
  | Unhandled;
export function createEmailFeedbackSession(deps: EdgeDependencies, opts: { readonly providerName?: string } = {}) {
  const provider = opts.providerName ?? "resend";
  return {
    async receive(eventId: string, event: ResendEmailEvent): Promise<EmailFeedbackOutcome> {
      const wanted = resendSuppressionReason(event);
      if ("ignored" in wanted) return { handled: false, reason: wanted.ignored };
      const hit = await loadTagged(deps, event.data.tags?.zs_tenant, event.data.tags?.zs_delivery, "email", provider, "untagged");
      if (!hit.ok) return { handled: false, reason: hit.reason };
      const { tenantId, deliveryId, row } = hit, address = row.recipient_address!;
      if (row.provider_message_id !== null && row.provider_message_id !== event.data.email_id)
        return { handled: false, reason: "email_mismatch" };
      if (!event.data.to.some((to) => to.trim().toLowerCase() === address.toLowerCase()))
        return { handled: false, reason: "recipient_mismatch" };
      const run = directDispatch(deps, tenantId, emailFeedbackActorId(tenantId), only(C.SUPPRESSION_RECORD_ACTION));
      const result = await suppressCmd(run, tenantId, `email-feedback:${eventId}`, "email", address, wanted.reason,
        `${provider}:${event.type}:${deliveryId}`.slice(0, 200));
      return { handled: true, tenantId, deliveryId, result };
    },
  };
}
export type EmailFeedbackSession = ReturnType<typeof createEmailFeedbackSession>;
export type SmsStatusOutcome =
  | { readonly handled: true; readonly result: C.SmsStatusResult; readonly suppressed: boolean } | Unhandled;
export function createSmsStatusSession(deps: EdgeDependencies, opts: { readonly providerName?: string } = {}) {
  const provider = opts.providerName ?? "twilio";
  return {
    async receive(tenant: string, delivery: string, cb: TwilioStatusCallback): Promise<SmsStatusOutcome> {
      const hit = await loadTagged(deps, tenant, delivery, "sms", provider, "unknown_delivery");
      if (!hit.ok) return { handled: false, reason: hit.reason };
      const { tenantId, deliveryId, row } = hit, address = row.recipient_address!;
      const other = await deps.db.tenant(tenantId, (tx) => qHit(tx,
        "SELECT 1 FROM sms_status_events WHERE tenant_id=$1 AND delivery_id=$2 AND provider_message_id<>$3 LIMIT 1",
        [tenantId, deliveryId, cb.MessageSid]));
      if (address !== cb.To) return { handled: false, reason: "recipient_mismatch" };
      if ((row.provider_message_id !== null && row.provider_message_id !== cb.MessageSid) || other)
        return { handled: false, reason: "message_mismatch" };
      const run = directDispatch(deps, tenantId, smsStatusActorId(tenantId),
        only(C.SMS_STATUS_RECORD_ACTION, C.SUPPRESSION_RECORD_ACTION));
      const result = await recordSmsStatus(directCommand(tenantId, `sms-status:${cb.MessageSid}:${cb.MessageStatus}`,
        C.SMS_STATUS_RECORD_ACTION, "delivery", deliveryId,
        { deliveryId, providerMessageId: cb.MessageSid, status: cb.MessageStatus, errorCode: cb.ErrorCode }), { dispatch: run });
      const suppressed = cb.ErrorCode === TWILIO_OPTED_OUT_ERROR;
      if (suppressed)
        await suppressCmd(run, tenantId, `sms-status:${cb.MessageSid}:stop`, "sms", address, "stop", `${provider}:${cb.MessageSid}`);
      return { handled: true, result, suppressed };
    },
  };
}
export type SmsStatusSession = ReturnType<typeof createSmsStatusSession>;
export type KeywordReplies = "provider" | "app";
export const tenantSmsReplies = (name: string, helpReply: string | null): InboundSmsReplies => ({
  stop: `${name}: You are unsubscribed and will get no more messages. Reply START to resubscribe.`,
  start: `${name}: You are resubscribed. Reply STOP to opt out.`,
  help: helpReply ?? `${name}: Reply STOP to opt out, START to resubscribe. Msg & data rates may apply.`,
});
export type InboundTextOutcome =
  | { readonly handled: true; readonly keyword: "stop" | "start" | "help"; readonly reply: string | null } | Unhandled;
export function createTwilioInboundSession(deps: EdgeDependencies, opts: { readonly keywordReplies?: KeywordReplies } = {}) {
  const mode = opts.keywordReplies ?? "provider";
  return {
    async receive(tenant: string, msg: TwilioInbound): Promise<InboundTextOutcome> {
      const tenantId = C.uuidSchema.safeParse(tenant);
      if (!tenantId.success) return { handled: false, reason: "unknown_number" };
      if (smsKeyword(msg.Body) === null) return { handled: false, reason: "not_a_keyword" };
      const num = await deps.db.tenant(tenantId.data, (tx) => qFirst<{ phone_number: string; help_reply: string | null; name: string }>(tx,
        "SELECT n.phone_number,n.help_reply,t.name FROM sms_numbers n JOIN tenants t ON t.tenant_id=n.tenant_id WHERE n.tenant_id=$1",
        [tenantId.data]));
      if (!num || num.phone_number !== msg.To) return { handled: false, reason: "unknown_number" };
      if (!C.contactPhoneSchema.safeParse(msg.From).success) return { handled: false, reason: "sender_not_e164" };
      const replies = mode === "app" ? tenantSmsReplies(num.name, num.help_reply) : null;
      const res = await createInboundSmsSession(deps, tenantId.data, replies)
        .receive({ from: msg.From, body: msg.Body, providerMessageId: msg.MessageSid });
      return res.keyword === null ? { handled: false, reason: "not_a_keyword" }
        : { handled: true, keyword: res.keyword, reply: res.reply };
    },
  };
}
export type TwilioInboundSession = ReturnType<typeof createTwilioInboundSession>;
