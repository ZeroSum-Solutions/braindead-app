// M3d stop paths (delivery.md D-9, twilio.md T-8, outreach OS-18).
import * as C from "@zs/contracts";
import { parseOrFail } from "../crm/rows.js";
import { liftSuppression, recordSmsReply, recordSuppression, smsKeyword, suppressionTargetId } from "../delivery/suppression.js";
import { verifyUnsubscribeToken, type UnsubscribeSecrets } from "../delivery/unsubscribe.js";
import { directCommand, only } from "./dispatch-util.js";
import { derivedId } from "./ids.js";
import { directDispatch, parseInput, type EdgeDependencies } from "./session.js";

export const unsubscribeActorId = (tId: string) => derivedId(tId, "public-unsubscribe", "actor");
export const inboundSmsActorId = (tId: string) => derivedId(tId, "inbound-sms", "actor");
export function createUnsubscribeSession(deps: EdgeDependencies, secrets: UnsubscribeSecrets) {
  /** Resolves signed token to delivery or outreach send (ignores outreach allowlist so stops stay stopped). */
  async function resolve(token: string) {
    const ref = verifyUnsubscribeToken(secrets, token);
    if (!ref) throw new C.NotFound();
    const found = await deps.db.tenant(ref.tenantId, async (tx) => {
      const d = (await tx.query<{ channel: C.DeliveryChannel; recipient_address: string | null }>(
        "SELECT channel,recipient_address FROM message_deliveries WHERE tenant_id=$1 AND id=$2",
        [ref.tenantId, ref.deliveryId])).rows[0];
      if (d) return d.channel === "email" && d.recipient_address
        ? { address: d.recipient_address, source: `email:${ref.deliveryId}` } : null;
      const s = (await tx.query<{ recipient_address: string }>(
        "SELECT recipient_address FROM outreach_sends WHERE tenant_id=$1 AND id=$2", [ref.tenantId, ref.deliveryId])).rows[0];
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
      const targetId = suppressionTargetId(ref.tenantId, "email", address);
      return recordSuppression(directCommand(ref.tenantId, `unsubscribe:${ref.deliveryId}`, C.SUPPRESSION_RECORD_ACTION,
        "suppression", targetId, { channel: "email", address, reason: "unsubscribe", source }), { dispatch: run });
    },
  };
}
export interface InboundSmsReplies { readonly stop: string; readonly start: string; readonly help: string }
export const DEFAULT_SMS_REPLIES: InboundSmsReplies = Object.freeze({
  stop: "You are unsubscribed and will get no more messages. Reply START to resubscribe.",
  start: "You are resubscribed. Reply STOP to opt out.",
  help: "Reply STOP to opt out. Reply START to resubscribe.",
});
export function createInboundSmsSession(
  deps: EdgeDependencies, tenant: string, replies: InboundSmsReplies | null = DEFAULT_SMS_REPLIES,
) {
  const tenantId = C.uuidSchema.parse(tenant);
  const run = directDispatch(deps, tenantId, inboundSmsActorId(tenantId),
    only(C.SUPPRESSION_RECORD_ACTION, C.SUPPRESSION_LIFT_ACTION, C.SMS_REPLY_RECORD_ACTION));
  /** T-8: first reply per provider message stands, even if reply settings change before retry. */
  async function replyOnce(msg: C.InboundSms, targetId: string, keyword: "stop" | "start" | "help", text: string | null) {
    if (text === null) return null;
    const key = `sms-inbound:${msg.providerMessageId}:reply`;
    try {
      const cmd = directCommand(tenantId, key, C.SMS_REPLY_RECORD_ACTION, "suppression", targetId,
        { address: msg.from, keyword, reply: text });
      return (await recordSmsReply(cmd, { dispatch: run })).reply;
    } catch (err) {
      if (!(err instanceof C.IdempotencyConflict)) throw err;
      const stored = await deps.db.tenant(tenantId, async (tx) => (await tx.query<{ result: unknown }>(
        "SELECT result FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [tenantId, key])).rows[0]?.result);
      return parseOrFail(C.inboundSmsReplySchema, stored).reply;
    }
  }
  return {
    async receive(body: unknown) {
      const msg = parseInput(C.inboundSmsSchema, body, "inbound message");
      const kw = smsKeyword(msg.body);
      if (kw === null) return { keyword: null, reply: null };
      const targetId = suppressionTargetId(tenantId, "sms", msg.from);
      if (kw === "help") return { keyword: kw, reply: await replyOnce(msg, targetId, kw, replies?.help ?? null) };
      const key = `sms-inbound:${msg.providerMessageId}`;
      const p = { channel: "sms" as const, address: msg.from, reason: "stop" as const, source: `sms:${msg.providerMessageId}` };
      if (kw === "stop") {
        await recordSuppression(directCommand(tenantId, key, C.SUPPRESSION_RECORD_ACTION, "suppression", targetId, p),
          { dispatch: run });
        return { keyword: kw, reply: await replyOnce(msg, targetId, kw, replies?.stop ?? null) };
      }
      const lifted = await liftSuppression(directCommand(tenantId, key, C.SUPPRESSION_LIFT_ACTION, "suppression", targetId, p),
        { dispatch: run });
      return { keyword: kw, reply: lifted.suppressed ? null : await replyOnce(msg, targetId, kw, replies?.start ?? null) };
    },
  };
}
