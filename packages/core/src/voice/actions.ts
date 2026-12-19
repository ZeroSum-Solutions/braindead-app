// Missed-call text-back actions (T-10..T-14); voice-webhook principal only (edge/voice-session.ts).
import {
  Conflict, MESSAGE_SEND_REQUESTED, NotFound, VOICE_CALL_RECORD_ACTION, VOICE_TEXTBACK_OPTIN_ACTION,
  VOICE_VOICEMAIL_RECORD_ACTION, VOICEMAIL_AUDIO_DAYS, ValidationFailed, voiceCallCommandSchema,
  voiceOptinCommandSchema, voiceVoicemailCommandSchema,
  type JsonValue, type MessageSendRequested, type Target, type VoiceCallResult,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { z } from "zod";
import type { ActionHandler } from "../actions/dispatch.js";
import { currentTenant } from "../booking/create.js";
import { lockIdentities } from "../crm/contact.js";
import { parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";

interface CallRow {
  from_e164: string | null; to_e164: string; dial_status: string | null; offered: boolean | null;
  offer_reason: string | null; mailbox_open: boolean | null; disclosure_version: string | null;
}
const CALL_COLS = "from_e164, to_e164, dial_status, offered, offer_reason, mailbox_open, disclosure_version";
export const voiceCallTargetId = (tenantId: string, callSid: string) => derivedId(tenantId, callSid, "voice-call");
export const textbackBody = (name: string, bookingUrl: string) => `${name}: Book here: ${bookingUrl}`; // D-9 adds opt-out

const lockCall = async (tx: Transaction, tid: string, callSid: string, required = false): Promise<CallRow> => {
  const row = (await tx.query<CallRow>(
    `SELECT ${CALL_COLS} FROM voice_calls WHERE tenant_id=$1 AND call_sid=$2 FOR UPDATE`, [tid, callSid])).rows[0];
  if (!row && required) throw new NotFound();
  return row!;
};
const resolveVoiceCall = async (tx: Transaction, t: Target): Promise<Target | null> => {
  if (t.type !== "voice_call") throw new ValidationFailed("Voice actions require a voice_call target");
  const tid = await currentTenant(tx);
  return tid && tid === t.tenantId ? { tenantId: tid, type: "voice_call", id: t.id } : null;
};
const voiceAction = <S extends z.ZodType<{ payload: { callSid: string } }>>(
  schema: S,
  fn: (a: { tx: Transaction; tid: string; p: z.infer<S>["payload"]; now: Date }) => ReturnType<ActionHandler["handle"]>,
): ActionHandler => ({
  resolveTarget: resolveVoiceCall,
  handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(schema, command);
    if (command.target.id !== voiceCallTargetId(binding.tenantId, p.callSid))
      throw new ValidationFailed("Target must name the call");
    return fn({ tx, tid: binding.tenantId, p, now });
  },
});

export const voiceCallHandler = voiceAction(voiceCallCommandSchema, async ({ tx, tid, p, now }) => {
  if (p.step === "incoming") {
    const num = (await tx.query<{ phone_number: string }>("SELECT phone_number FROM voice_numbers WHERE tenant_id=$1", [tid])).rows[0];
    if (!num || num.phone_number !== p.to) throw new NotFound();
    const w = await tx.query(
      `INSERT INTO voice_calls (tenant_id,call_sid,from_e164,to_e164,incoming_twiml,created_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, call_sid) DO NOTHING`, [tid, p.callSid, p.from, p.to, p.twiml, now]);
    const r = await lockCall(tx, tid, p.callSid, true);
    return { result: { callSid: p.callSid, step: "incoming", recorded: w.rowCount === 1, offered: r.offered,
      offerReason: r.offer_reason as VoiceCallResult["offerReason"],
      mailboxOpen: r.mailbox_open } satisfies VoiceCallResult as unknown as JsonValue };
  }
  const r = await lockCall(tx, tid, p.callSid, true);
  if (p.offered && (r.from_e164 === null || !p.mailboxOpen || p.disclosureVersion === null))
    throw new ValidationFailed("A call without a caller number or a mailbox cannot be offered the text");
  const rec = r.dial_status === null;
  if (rec) await tx.query(
    `UPDATE voice_calls SET dial_status=$3,offered=$4,offer_reason=$5,mailbox_open=$6,disclosure_version=$7
      WHERE tenant_id=$1 AND call_sid=$2`,
    [tid, p.callSid, p.dialStatus, p.offered, p.offerReason, p.mailboxOpen, p.offered ? p.disclosureVersion : null]);
  return { result: { callSid: p.callSid, step: "dial", recorded: rec, offered: rec ? p.offered : r.offered,
    offerReason: (rec ? p.offerReason : r.offer_reason) as VoiceCallResult["offerReason"],
    mailboxOpen: rec ? p.mailboxOpen : r.mailbox_open } satisfies VoiceCallResult as unknown as JsonValue };
});

export const voiceOptinHandler = voiceAction(voiceOptinCommandSchema, async ({ tx, tid, p, now }) => {
  const call = await lockCall(tx, tid, p.callSid, true);
  if (call.offered !== true || call.from_e164 === null)
    throw new Conflict("The call was not offered the text", { reason: "not_offered" });
  if (call.disclosure_version !== p.disclosureVersion)
    throw new Conflict("The offer named other wording", { reason: "disclosure_changed" });
  const disc = (await tx.query<{ text: string }>(
    "SELECT text FROM voice_textback_disclosures WHERE tenant_id=$1 AND version=$2", [tid, p.disclosureVersion])).rows[0];
  if (!disc) throw new NotFound();
  const setup = (await tx.query<{ booking_url: string | null; name: string }>(
    "SELECT v.booking_url, t.name FROM voice_numbers v JOIN tenants t ON t.tenant_id=v.tenant_id WHERE v.tenant_id=$1", [tid])).rows[0];
  if (!setup?.booking_url) throw new Conflict("The tenant has no booking link to send", { reason: "text_back_off" });
  const caller = call.from_e164;
  await lockIdentities(tx, tid, { email: null, phone: caller, contactId: p.contactId });
  const existing = (await tx.query<{ id: string }>(
    "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND e164_phone=$2 ORDER BY id LIMIT 1 FOR UPDATE", [tid, caller])).rows[0];
  const contactId = existing?.id ?? p.contactId;
  if (!existing) {
    if ((await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tid, contactId])).rowCount)
      throw new Conflict("The contact ID is already in use", { reason: "id_in_use" });
    await tx.query(`INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
      VALUES ($1,$2,NULL,NULL,$3,$4,$4)`, [tid, contactId, caller, now]);
  }
  // C-10 fill-only: never overwrite a recorded grant or denial.
  const consent = (await tx.query<{ status: string }>(
    "SELECT status FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$2 AND channel='sms'", [tid, contactId])).rows[0];
  if (consent?.status === "denied") return { result: { callSid: p.callSid, outcome: "denied", contactId, messageId: null } };
  await tx.query(`INSERT INTO voice_textback_consents (tenant_id,call_sid,contact_id,caller_e164,disclosure_version,
    disclosure_text,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tid, p.callSid, contactId, caller, p.disclosureVersion, disc.text, now]);
  if (!consent) {
    await tx.query(`INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
      VALUES ($1,$2,'sms','granted',$3,$4)`, [tid, contactId, `twilio-voice:${p.callSid}`, now]);
    if (existing) await tx.query("UPDATE crm_contacts SET updated_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, contactId, now]);
  }
  const event: MessageSendRequested = { messageId: p.messageId, contactId, channel: "sms", purpose: "transactional",
    subject: null, body: textbackBody(setup.name, setup.booking_url), destination: null }; // D-6: re-checked at delivery
  return { result: { callSid: p.callSid, outcome: "requested", contactId, messageId: p.messageId },
    event: { type: MESSAGE_SEND_REQUESTED, payload: { ...event } } };
});

export const voiceVoicemailHandler = voiceAction(voiceVoicemailCommandSchema, async ({ tx, tid, p, now }) => {
  const call = await lockCall(tx, tid, p.callSid, true);
  if (call.mailbox_open !== true) throw new Conflict("The call has no open mailbox", { reason: "mailbox_closed" });
  const contact = call.from_e164 === null ? undefined : (await tx.query<{ id: string }>(
    "SELECT id FROM crm_contacts WHERE tenant_id=$1 AND e164_phone=$2 ORDER BY id LIMIT 1", [tid, call.from_e164])).rows[0];
  const w = await tx.query(`INSERT INTO voicemails (tenant_id,id,call_sid,caller_e164,contact_id,recording_sid,
    duration_seconds,status,recorded_at,audio_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'new',$8,$9)
    ON CONFLICT (tenant_id, call_sid) DO NOTHING`,
    [tid, p.voicemailId, p.callSid, call.from_e164, contact?.id ?? null, p.recordingSid, p.durationSeconds, now,
      new Date(now.getTime() + VOICEMAIL_AUDIO_DAYS * 86_400_000)]);
  const stored = (await tx.query<{ id: string; contact_id: string | null }>(
    "SELECT id, contact_id FROM voicemails WHERE tenant_id=$1 AND call_sid=$2", [tid, p.callSid])).rows[0]!;
  return { result: { callSid: p.callSid, voicemailId: stored.id, contactId: stored.contact_id, recorded: w.rowCount === 1 } };
});

export const voiceHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [VOICE_CALL_RECORD_ACTION]: voiceCallHandler,
  [VOICE_TEXTBACK_OPTIN_ACTION]: voiceOptinHandler,
  [VOICE_VOICEMAIL_RECORD_ACTION]: voiceVoicemailHandler,
});
