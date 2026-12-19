// M5 Twilio SMS webhooks (twilio.md T-6, T-8).
import {
  SMS_STATUS_RECORD_ACTION, SUPPRESSION_RECORD_ACTION, contactPhoneSchema, uuidSchema, type SmsStatusResult,
} from "@zs/contracts";
import { recordSmsStatus } from "../delivery/sms-status.js";
import { recordSuppression, smsKeyword, suppressionTargetId } from "../delivery/suppression.js";
import { TWILIO_OPTED_OUT_ERROR, type TwilioInbound, type TwilioStatusCallback } from "../delivery/twilio-webhook.js";
import { createInboundSmsSession, type InboundSmsReplies } from "./delivery-session.js";
import { directCommand, loadDelivery, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, type EdgeDependencies } from "./session.js";

export const smsStatusActorId = (tId: string) => derivedId(tId, "sms-status", "actor");
export type SmsStatusOutcome =
  | { readonly handled: true; readonly result: SmsStatusResult; readonly suppressed: boolean }
  | { readonly handled: false; readonly reason: string };
export function createSmsStatusSession(deps: EdgeDependencies, opts: { readonly providerName?: string } = {}) {
  const provider = opts.providerName ?? "twilio";
  return {
    async receive(tenant: string, delivery: string, cb: TwilioStatusCallback): Promise<SmsStatusOutcome> {
      const t = uuidSchema.safeParse(tenant), d = uuidSchema.safeParse(delivery);
      if (!t.success || !d.success) return { handled: false, reason: "unknown_delivery" };
      const [tenantId, deliveryId] = [t.data, d.data];
      const row = await loadDelivery(deps.db, tenantId, deliveryId, "sms", provider);
      if (!row?.recipient_address) return { handled: false, reason: "unknown_delivery" };
      const other = await deps.db.tenant(tenantId, async (tx) => (await tx.query(
        "SELECT 1 FROM sms_status_events WHERE tenant_id=$1 AND delivery_id=$2 AND provider_message_id<>$3 LIMIT 1",
        [tenantId, deliveryId, cb.MessageSid])).rowCount === 1);
      if (row.recipient_address !== cb.To) return { handled: false, reason: "recipient_mismatch" };
      if ((row.provider_message_id !== null && row.provider_message_id !== cb.MessageSid) || other)
        return { handled: false, reason: "message_mismatch" };
      const run = directDispatch(deps, tenantId, smsStatusActorId(tenantId),
        only(SMS_STATUS_RECORD_ACTION, SUPPRESSION_RECORD_ACTION));
      const result = await recordSmsStatus(directCommand(
        tenantId, `sms-status:${cb.MessageSid}:${cb.MessageStatus}`, SMS_STATUS_RECORD_ACTION, "delivery", deliveryId,
        { deliveryId, providerMessageId: cb.MessageSid, status: cb.MessageStatus, errorCode: cb.ErrorCode },
      ), { dispatch: run });
      const suppressed = cb.ErrorCode === TWILIO_OPTED_OUT_ERROR;
      if (suppressed) {
        const address = row.recipient_address;
        await recordSuppression(directCommand(
          tenantId, `sms-status:${cb.MessageSid}:stop`, SUPPRESSION_RECORD_ACTION, "suppression",
          suppressionTargetId(tenantId, "sms", address),
          { channel: "sms", address, reason: "stop", source: `${provider}:${cb.MessageSid}` },
        ), { dispatch: run });
      }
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
  | { readonly handled: true; readonly keyword: "stop" | "start" | "help"; readonly reply: string | null }
  | { readonly handled: false; readonly reason: string };
export function createTwilioInboundSession(deps: EdgeDependencies, opts: { readonly keywordReplies?: KeywordReplies } = {}) {
  const mode = opts.keywordReplies ?? "provider";
  return {
    async receive(tenant: string, msg: TwilioInbound): Promise<InboundTextOutcome> {
      const tenantId = uuidSchema.safeParse(tenant);
      if (!tenantId.success) return { handled: false, reason: "unknown_number" };
      if (smsKeyword(msg.Body) === null) return { handled: false, reason: "not_a_keyword" };
      const sql = `SELECT n.phone_number,n.help_reply,t.name FROM sms_numbers n
        JOIN tenants t ON t.tenant_id=n.tenant_id WHERE n.tenant_id=$1`;
      const num = await deps.db.tenant(tenantId.data, async (tx) => (await tx.query<{
        phone_number: string; help_reply: string | null; name: string;
      }>(sql, [tenantId.data])).rows[0]);
      if (!num || num.phone_number !== msg.To) return { handled: false, reason: "unknown_number" };
      if (!contactPhoneSchema.safeParse(msg.From).success) return { handled: false, reason: "sender_not_e164" };
      const replies = mode === "app" ? tenantSmsReplies(num.name, num.help_reply) : null;
      const res = await createInboundSmsSession(deps, tenantId.data, replies)
        .receive({ from: msg.From, body: msg.Body, providerMessageId: msg.MessageSid });
      return res.keyword === null ? { handled: false, reason: "not_a_keyword" }
        : { handled: true, keyword: res.keyword, reply: res.reply };
    },
  };
}
export type TwilioInboundSession = ReturnType<typeof createTwilioInboundSession>;
