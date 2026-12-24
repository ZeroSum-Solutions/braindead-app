import { z } from "zod";
import { cmdSchema, idSchema, nonnegInt, obj, oneLinePgText, postgresText } from "./primitives.js";
import { contactEmailInputSchema, contactPhoneSchema } from "./crm.js";

/** M3d wallet and delivery boundary (delivery.md D-1..D-11, twilio.md T-5..T-8). */
const pgText = (min: number, max: number) => postgresText(min, max, "Invalid Postgres text");
export const deliveryChannelSchema = z.enum(["email", "sms"]);
export type DeliveryChannel = z.infer<typeof deliveryChannelSchema>;
export const deliveryPurposeSchema = z.enum(["transactional", "marketing"]);
export type DeliveryPurpose = z.infer<typeof deliveryPurposeSchema>;
export const MESSAGE_SEND_REQUESTED = "message.send_requested";
export const EMAIL_BODY_MAX = 20000;
export const EMAIL_SUBJECT_MAX = 998;
export const SMS_BODY_MAX = 1530;
/** D-6 rev 6: normalized approved address (lowercased email or E.164); narrows delivery only. */
export const sendDestinationSchema = pgText(1, 254);

const sendBase = {
  messageId: idSchema, contactId: idSchema, purpose: deliveryPurposeSchema, destination: sendDestinationSchema.nullable().default(null),
};
export const messageSendRequestedSchema = z.discriminatedUnion("channel", [
  obj({
    ...sendBase, channel: z.literal("email"),
    subject: oneLinePgText(1, EMAIL_SUBJECT_MAX, "Subject must be one line"), body: pgText(1, EMAIL_BODY_MAX),
  }),
  obj({ ...sendBase, channel: z.literal("sms"), subject: z.null().default(null), body: pgText(1, SMS_BODY_MAX) }),
]);
export type MessageSendRequested = z.infer<typeof messageSendRequestedSchema>;
export const deliveryStatusSchema = z.enum(["pending", "leased", "uncertain", "sent", "blocked", "dead"]);
export const deliveryFinalReasonSchema = z.enum([
  "suppressed", "consent_denied", "consent_missing", "approval_revoked", "approval_missing", "no_address",
  "provider_rejected", "max_attempts", "insufficient_funds", "dedupe_window_expired", "outcome_unknown",
  "settled_not_sent", "worker_error", "address_changed", "booking_not_completed", "destination_changed",
  "agents_stopped",
]);
export type DeliveryFinalReason = z.infer<typeof deliveryFinalReasonSchema>;
export const walletSummarySchema = obj({
  currency: z.string().regex(/^[a-z]{3}$/), balance: nonnegInt, reserved: nonnegInt, available: nonnegInt,
});
export type WalletSummary = z.infer<typeof walletSummarySchema>;
/** D-11: kept in sync with SQL check on wallet_reservations.job_kind. */
export const WALLET_JOB_KINDS = ["message_delivery", "enrichment", "image_job", "voice_minutes", "browser_run"] as const;
export const walletJobKindSchema = z.enum(WALLET_JOB_KINDS);
export const suppressionReasonSchema = z.enum(["unsubscribe", "stop", "bounce", "complaint", "manual"]);
export const suppressionAddressSchema = z.discriminatedUnion("channel", [
  obj({ channel: z.literal("email"), address: contactEmailInputSchema }),
  obj({ channel: z.literal("sms"), address: contactPhoneSchema }),
]);

export const SUPPRESSION_RECORD_ACTION = "suppression.record";
export const SUPPRESSION_LIFT_ACTION = "suppression.lift";
export const SMS_REPLY_RECORD_ACTION = "sms.reply.record";
export const SMS_STATUS_RECORD_ACTION = "sms.status.record";
const suppressionFields = { reason: suppressionReasonSchema, source: pgText(1, 200) };
export const recordSuppressionInputSchema = z.discriminatedUnion("channel", [
  obj({ channel: z.literal("email"), address: contactEmailInputSchema, ...suppressionFields }),
  obj({ channel: z.literal("sms"), address: contactPhoneSchema, ...suppressionFields }),
]);
export const recordSuppressionCommandSchema = cmdSchema(SUPPRESSION_RECORD_ACTION, "suppression", recordSuppressionInputSchema);
export const liftSuppressionInputSchema = obj({
  channel: z.literal("sms"), address: contactPhoneSchema, reason: z.literal("stop"), source: pgText(1, 200),
});
export const liftSuppressionCommandSchema = cmdSchema(SUPPRESSION_LIFT_ACTION, "suppression", liftSuppressionInputSchema);
export const suppressionResultSchema = obj({ channel: deliveryChannelSchema, suppressed: z.boolean(), changed: z.boolean() });
export const inboundSmsSchema = obj({ from: contactPhoneSchema, body: pgText(0, SMS_BODY_MAX), providerMessageId: pgText(1, 180) });
export const inboundSmsReplySchema = obj({ keyword: z.enum(["stop", "start", "help"]).nullable(), reply: z.string().nullable() });
export const smsReplyInputSchema = obj({ address: contactPhoneSchema, keyword: z.enum(["stop", "start", "help"]), reply: pgText(1, 1000) });
export const smsReplyCommandSchema = cmdSchema(SMS_REPLY_RECORD_ACTION, "suppression", smsReplyInputSchema);
export const smsStatusInputSchema = obj({
  deliveryId: idSchema, providerMessageId: z.string().regex(/^(SM|MM)[0-9a-f]{32}$/),
  status: z.string().regex(/^[a-z_]{1,40}$/), errorCode: z.string().regex(/^[0-9]{1,10}$/).nullable(),
});
export const smsStatusCommandSchema = cmdSchema(SMS_STATUS_RECORD_ACTION, "delivery", smsStatusInputSchema);
export const smsStatusResultSchema = obj({ deliveryId: idSchema, status: z.string(), recorded: z.boolean() });
export type InboundSms = z.infer<typeof inboundSmsSchema>; export type InboundSmsReply = z.infer<typeof inboundSmsReplySchema>;
export type SmsStatusResult = z.infer<typeof smsStatusResultSchema>;
export type SuppressionResult = z.infer<typeof suppressionResultSchema>; export type WalletJobKind = z.infer<typeof walletJobKindSchema>;
