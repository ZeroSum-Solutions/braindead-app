import { z } from "zod";
import { idCmdSchema, idSchema, obj, postgresText } from "./primitives.js";

/** Inbound email slice 1 (IE-2..IE-21): metadata-only receive, never stores body (IE-35). */
export const INBOUND_HANDLE_PATTERN = /^[a-z2-7]{16}$/;
export const INBOUND_LOCAL_PART_PATTERN = /^([a-z2-7]{16})(?:\+([a-z2-7]{16}))?$/;
export const [
  INBOUND_RECIPIENT_LIMIT, INBOUND_WEBHOOK_MAX_BYTES, INBOUND_ADMISSION_LIMIT, INBOUND_ADMISSION_WINDOW_MS,
  INBOUND_SUBJECT_LIMIT, INBOUND_FROM_LIMIT,
] = [50, 256 * 1024, 2000, 24 * 60 * 60 * 1000, 200, 320] as const;
export const INBOUND_EMAIL_RECEIVE_ACTION = "inbound.email.receive";
export const INBOUND_EMAIL_RECEIVED_EVENT = "inbound.email.received";
export const INBOUND_EMAIL_IDEMPOTENCY_PREFIX = "email-inbound:";
export const INBOUND_EMAIL_ACTIONS = Object.freeze([INBOUND_EMAIL_RECEIVE_ACTION] as const);

export const providerEmailIdSchema = z.string().min(1).max(200 - INBOUND_EMAIL_IDEMPOTENCY_PREFIX.length)
  .regex(/^[\x21-\x7e]+$/, "Expected a provider email ID");
export const inboundReplyRefSchema = z.string().regex(INBOUND_HANDLE_PATTERN, "Expected a reply reference");
const noCtrl = /^[^\x00-\x1f\x7f-\x9f]+$/;
export const inboundEmailReceiveInputSchema = obj({
  inboundEmailId: idSchema, provider: z.literal("resend"), providerEmailId: providerEmailIdSchema,
  addressId: idSchema, replyRef: inboundReplyRefSchema.nullable(),
  fromAddress: postgresText(1, INBOUND_FROM_LIMIT, "Invalid Postgres text").regex(noCtrl, "A sender address has no control characters"),
  subject: postgresText(1, INBOUND_SUBJECT_LIMIT, "Invalid Postgres text")
    .regex(noCtrl, "A subject is one line with no control characters").nullable(),
});
export const inboundEmailReceiveCommandSchema = idCmdSchema(
  INBOUND_EMAIL_RECEIVE_ACTION, "inbound_email", inboundEmailReceiveInputSchema,
  "inboundEmailId");
export const inboundEmailReceiveResultSchema = obj({ inboundEmailId: idSchema, senderKey: idSchema });
export const inboundEmailReceivedEventSchema = obj({ inboundEmailId: idSchema });
