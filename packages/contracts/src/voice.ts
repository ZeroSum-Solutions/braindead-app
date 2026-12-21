import { z } from "zod";
import { cmdSchema, idSchema, intRange, obj, str } from "./primitives.js";
import { contactPhoneSchema } from "./crm.js";

/** Missed-call text-back (twilio.md T-10..T-14); voice-webhook principal only. */
export const callSidSchema = z.string().regex(/^CA[0-9a-f]{32}$/, "Expected a Twilio CallSid");
export const recordingSidSchema = z.string().regex(/^RE[0-9a-f]{32}$/, "Expected a Twilio RecordingSid");
export const voiceDisclosureVersionSchema = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/);
export const MISSED_DIAL_STATUSES = Object.freeze(["busy", "no-answer", "failed"] as const);
export const dialStatusSchema = z.enum(["completed", "busy", "no-answer", "failed", "canceled"]);
export const offerReasonSchema = z.enum([
  "offered", "answered", "canceled", "disabled", "no_caller_number", "suppressed", "sms_denied", "limit",
  "limiter_unavailable", "mailbox_full",
]);
export const VOICE_CALL_RECORD_ACTION = "voice.call.record";
export const VOICE_TEXTBACK_OPTIN_ACTION = "voice.textback.optin";
export const VOICE_VOICEMAIL_RECORD_ACTION = "voice.voicemail.record";
export const VOICE_ACTIONS = Object.freeze([VOICE_CALL_RECORD_ACTION, VOICE_TEXTBACK_OPTIN_ACTION, VOICE_VOICEMAIL_RECORD_ACTION] as const);
export const VOICEMAIL_AUDIO_DAYS = 30;

export const voiceCallInputSchema = z.discriminatedUnion("step", [
  obj({
    step: z.literal("incoming"), callSid: callSidSchema, from: contactPhoneSchema.nullable(),
    to: contactPhoneSchema, twiml: str(1, 2000),
  }),
  obj({
    step: z.literal("dial"), callSid: callSidSchema, dialStatus: dialStatusSchema, offered: z.boolean(),
    offerReason: offerReasonSchema, mailboxOpen: z.boolean(), disclosureVersion: voiceDisclosureVersionSchema.nullable(),
  }),
]);
export const voiceCallCommandSchema = cmdSchema(VOICE_CALL_RECORD_ACTION, "voice_call", voiceCallInputSchema);
export const voiceCallResultSchema = obj({
  callSid: callSidSchema, step: z.enum(["incoming", "dial"]), recorded: z.boolean(),
  offered: z.boolean().nullable(), offerReason: offerReasonSchema.nullable(), mailboxOpen: z.boolean().nullable(),
});
export const voiceOptinInputSchema = obj({
  callSid: callSidSchema, contactId: idSchema, messageId: idSchema, disclosureVersion: voiceDisclosureVersionSchema,
});
export const voiceOptinCommandSchema = cmdSchema(VOICE_TEXTBACK_OPTIN_ACTION, "voice_call", voiceOptinInputSchema);
export const voiceOptinResultSchema = obj({
  callSid: callSidSchema, outcome: z.enum(["requested", "denied"]), contactId: idSchema, messageId: idSchema.nullable(),
});
export const voiceVoicemailInputSchema = obj({
  callSid: callSidSchema, voicemailId: idSchema, recordingSid: recordingSidSchema, durationSeconds: intRange(1, 600),
});
export const voiceVoicemailCommandSchema = cmdSchema(VOICE_VOICEMAIL_RECORD_ACTION, "voice_call", voiceVoicemailInputSchema);
export const voiceVoicemailResultSchema = obj({
  callSid: callSidSchema, voicemailId: idSchema, contactId: idSchema.nullable(), recorded: z.boolean(),
});
export type DialStatus = z.infer<typeof dialStatusSchema>; export type OfferReason = z.infer<typeof offerReasonSchema>;
export type VoiceCallResult = z.infer<typeof voiceCallResultSchema>;
