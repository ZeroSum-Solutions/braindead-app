// Missed-call text-back webhooks (twilio.md T-10..T-14).
import * as C from "@zs/contracts";
import { parseOrFail } from "../crm/rows.js";
import { voiceCallTargetId } from "../voice/actions.js";
import { dial, gather, hangup, record, say, voiceResponse } from "../voice/twiml.js";
import { directCommand, only } from "./dispatch-util.js";
import { retryableAsUnavailable } from "./errors.js";
import { derivedId } from "./ids.js";
import { directDispatch, trimTrailingSlashes, type EdgeDependencies } from "./session.js";

export const voiceActorId = (tenantId: string) => derivedId(tenantId, "twilio-voice", "actor");
export interface VoiceCharge { readonly key: string; readonly rule: { readonly limit: number; readonly windowMs: number } }
export interface VoiceLimiter { take(charges: readonly VoiceCharge[]): Promise<{ readonly ok: boolean }> }
export interface VoiceSessionOptions { readonly webhookBaseUrl: string; readonly limiter: VoiceLimiter }
export interface VoiceIncoming { readonly CallSid: string; readonly From: string; readonly To: string }
const HOUR = 3_600_000, DAY = 24 * HOUR;
export const VOICE_LIMITS = Object.freeze({
  offerPerCaller: { limit: 1, windowMs: DAY }, offerPerTenant: { limit: 100, windowMs: DAY },
  voicemailPerCaller: { limit: 5, windowMs: HOUR }, voicemailPerTenant: { limit: 200, windowMs: DAY },
});
const refusal = (err: unknown) => {
  if (!(err instanceof C.ActionError)) throw err;
  const retry = retryableAsUnavailable(err);
  if (retry !== err) throw retry;
};
const MAILBOX_FULL = "Our mailbox is full. Please try again later. Goodbye.";
const CANNOT_ANSWER = "We cannot take your call right now. Please try again later. Goodbye.";
const MESSAGE_PROMPT = "Sorry we missed your call. Please leave a message after the beep.";
const TEXT_ON_ITS_WAY = "Thank you. Your booking link is on its way by text.";
interface Setup {
  readonly phone_number: string; readonly forward_to_e164: string; readonly ring_seconds: number;
  readonly textback_enabled: boolean; readonly booking_url: string | null; readonly disclosure_version: string | null;
}
interface Call {
  readonly from_e164: string | null; readonly dial_status: string | null; readonly offered: boolean | null;
  readonly offer_reason: C.OfferReason | null; readonly mailbox_open: boolean | null;
  readonly disclosure_version: string | null; readonly incoming_twiml: string;
}
export function createVoiceSession(deps: EdgeDependencies, options: VoiceSessionOptions) {
  const base = trimTrailingSlashes(options.webhookBaseUrl);
  const url = (tId: string, path: string) => `${base}/webhooks/twilio/voice/${tId}${path}`;
  const run = (tId: string) => directDispatch(deps, tId, voiceActorId(tId),
    only(C.VOICE_CALL_RECORD_ACTION, C.VOICE_TEXTBACK_OPTIN_ACTION, C.VOICE_VOICEMAIL_RECORD_ACTION));
  const step = (ids: { tenantId: string; callSid: string }, s: string, action: string, payload: C.JsonValue) =>
    run(ids.tenantId)(directCommand(
      ids.tenantId, `twilio-voice:${ids.callSid}:${s}`, action, "voice_call", voiceCallTargetId(ids.tenantId, ids.callSid), payload));
  const queryOne = <T extends Record<string, unknown>>(tId: string, sql: string, params: unknown[]) =>
    deps.db.tenant(tId, async (tx) => (await tx.query<T>(sql, params)).rows[0] ?? null);
  const loadSetup = (tId: string) => queryOne<Setup & Record<string, unknown>>(tId,
    `SELECT phone_number,forward_to_e164,ring_seconds,textback_enabled,booking_url,disclosure_version
       FROM voice_numbers WHERE tenant_id=$1`, [tId]);
  const loadCall = (tId: string, callSid: string) => queryOne<Call & Record<string, unknown>>(tId,
    `SELECT from_e164,dial_status,offered,offer_reason,mailbox_open,disclosure_version,incoming_twiml
       FROM voice_calls WHERE tenant_id=$1 AND call_sid=$2`, [tId, callSid]);
  const smsBlocked = (tId: string, num: string) => deps.db.tenant(tId, async (tx) => {
    const sup = await tx.query("SELECT 1 FROM suppressions WHERE tenant_id=$1 AND channel='sms' AND address=$2", [tId, num]);
    if (sup.rowCount) return "suppressed" as const;
    const denied = await tx.query(
      `SELECT 1 FROM crm_contacts c JOIN crm_contact_consent k ON k.tenant_id=c.tenant_id AND k.contact_id=c.id
        WHERE c.tenant_id=$1 AND c.e164_phone=$2 AND k.channel='sms' AND k.status='denied'`, [tId, num]);
    return denied.rowCount ? "sms_denied" as const : null;
  });
  const voicemail = (tId: string) => [
    say(MESSAGE_PROMPT),
    record({ action: url(tId, "/recording?step=done"), statusCallback: url(tId, "/recording"), maxLength: 120, timeout: 5 }),
  ];
  const chargePair = async (k1: string, r1: VoiceCharge["rule"], k2: string, r2: VoiceCharge["rule"]) => {
    try { return (await options.limiter.take([{ key: k1, rule: r1 }, { key: k2, rule: r2 }])).ok ? "ok" : "refused"; }
    catch { return "unavailable"; }
  };
  const parseIds = (tenant: string, callSid: string) => {
    const t = C.uuidSchema.safeParse(tenant), c = C.callSidSchema.safeParse(callSid);
    return t.success && c.success ? { tenantId: t.data, callSid: c.data } : null;
  };
  async function answerFor(tId: string, call: Call): Promise<string> {
    if (call.offer_reason === "limiter_unavailable") return voiceResponse(say(CANNOT_ANSWER), hangup());
    if (call.offer_reason === "mailbox_full") return voiceResponse(say(MAILBOX_FULL), hangup());
    if (call.mailbox_open !== true) return voiceResponse(hangup());
    if (call.offered === true && call.disclosure_version !== null) {
      const row = await queryOne<{ text: string }>(tId,
        "SELECT text FROM voice_textback_disclosures WHERE tenant_id=$1 AND version=$2", [tId, call.disclosure_version]);
      if (row) {
        const action = url(tId, `/gather?v=${encodeURIComponent(call.disclosure_version)}`);
        return voiceResponse(gather(say(row.text), { action, timeout: 6 }), ...voicemail(tId));
      }
    }
    return voiceResponse(...voicemail(tId));
  }
  async function decide(tId: string, call: Call, setup: Setup, status: C.DialStatus) {
    const no = (reason: C.OfferReason, mailboxOpen = false) =>
      ({ offered: false, reason, mailboxOpen, version: null as string | null });
    if (status === "completed") return no("answered");
    if (status === "canceled") return no("canceled");
    if (!(C.MISSED_DIAL_STATUSES as readonly string[]).includes(status) || !setup.textback_enabled) return no("disabled");
    const mail = await chargePair(`voice-mail:${tId}:${call.from_e164 ?? "withheld"}`, VOICE_LIMITS.voicemailPerCaller,
      `voice-mail-tenant:${tId}`, VOICE_LIMITS.voicemailPerTenant);
    if (mail !== "ok") return no(mail === "refused" ? "mailbox_full" : "limiter_unavailable");
    if (call.from_e164 === null) return no("no_caller_number", true);
    if (setup.booking_url === null || setup.disclosure_version === null) return no("disabled", true);
    const blocked = await smsBlocked(tId, call.from_e164);
    if (blocked !== null) return no(blocked, true);
    const offer = await chargePair(`voice-offer:${tId}:${call.from_e164}`, VOICE_LIMITS.offerPerCaller,
      `voice-offer-tenant:${tId}`, VOICE_LIMITS.offerPerTenant);
    if (offer !== "ok") return no(offer === "refused" ? "limit" : "limiter_unavailable", offer === "refused");
    return { offered: true, reason: "offered" as const, mailboxOpen: true, version: setup.disclosure_version };
  }
  return {
    async incoming(tenant: string, call: VoiceIncoming) {
      const ids = parseIds(tenant, call.CallSid);
      if (!ids) return voiceResponse(hangup());
      const setup = await loadSetup(ids.tenantId);
      if (!setup || setup.phone_number !== call.To) return voiceResponse(hangup());
      const known = await loadCall(ids.tenantId, ids.callSid);
      if (known) return known.incoming_twiml;
      const from = C.contactPhoneSchema.safeParse(call.From);
      const answer = voiceResponse(dial(setup.forward_to_e164, {
        timeout: setup.ring_seconds, ...(setup.textback_enabled ? { action: url(ids.tenantId, "/dial") } : {}),
      }));
      try {
        await step(ids, "call", C.VOICE_CALL_RECORD_ACTION, {
          step: "incoming", callSid: ids.callSid, from: from.success ? from.data : null, to: setup.phone_number, twiml: answer,
        });
      } catch (err) {
        if (!(err instanceof C.IdempotencyConflict)) throw err;
        return (await loadCall(ids.tenantId, ids.callSid))?.incoming_twiml ?? answer;
      }
      return answer;
    },
    async dial(tenant: string, input: { readonly CallSid: string; readonly DialCallStatus: string }) {
      const ids = parseIds(tenant, input.CallSid), status = C.dialStatusSchema.safeParse(input.DialCallStatus);
      if (!ids || !status.success) return voiceResponse(hangup());
      // T-14: serialize per-call dial callbacks across instances so limits are charged once.
      return deps.db.tenant(ids.tenantId, async (lock) => {
        await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`voice-dial:${ids.tenantId}:${ids.callSid}`]);
        let call = await loadCall(ids.tenantId, ids.callSid);
        if (!call) return voiceResponse(hangup());
        if (call.dial_status !== null) return answerFor(ids.tenantId, call);
        const d = await decide(ids.tenantId, call, (await loadSetup(ids.tenantId))!, status.data);
        try {
          await step(ids, "dial", C.VOICE_CALL_RECORD_ACTION, {
            step: "dial", callSid: ids.callSid, dialStatus: status.data, offered: d.offered,
            offerReason: d.reason, mailboxOpen: d.mailboxOpen, disclosureVersion: d.version,
          });
        } catch (err) { if (!(err instanceof C.IdempotencyConflict)) throw err; }
        call = await loadCall(ids.tenantId, ids.callSid);
        return call ? answerFor(ids.tenantId, call) : voiceResponse(hangup());
      });
    },
    async gather(
      tenant: string, input: { readonly CallSid: string; readonly Digits: string | undefined }, version: string | undefined,
    ) {
      const ids = parseIds(tenant, input.CallSid);
      if (!ids) return voiceResponse(hangup());
      const call = await loadCall(ids.tenantId, ids.callSid);
      if (!call || call.mailbox_open !== true) return voiceResponse(hangup());
      const signed = C.voiceDisclosureVersionSchema.safeParse(version);
      if (input.Digits === "1" && call.offered === true && call.from_e164 !== null && signed.success
        && call.disclosure_version === signed.data) {
        try {
          const out = await step(ids, "optin", C.VOICE_TEXTBACK_OPTIN_ACTION, {
            callSid: ids.callSid, contactId: derivedId(ids.tenantId, ids.callSid, "contact"),
            messageId: derivedId(ids.tenantId, ids.callSid, "message"), disclosureVersion: signed.data,
          });
          if (parseOrFail(C.voiceOptinResultSchema, out.result).outcome === "requested")
            return voiceResponse(say(TEXT_ON_ITS_WAY), ...voicemail(ids.tenantId));
        } catch (err) { refusal(err); }
      }
      return voiceResponse(...voicemail(ids.tenantId));
    },
    async recording(tenant: string, input: {
      readonly CallSid: string; readonly RecordingSid?: string | undefined; readonly RecordingStatus?: string | undefined;
      readonly RecordingDuration?: string | undefined;
    }, st: string | undefined) {
      if (st === "done") return voiceResponse(hangup());
      const ids = parseIds(tenant, input.CallSid), rec = C.recordingSidSchema.safeParse(input.RecordingSid);
      const seconds = /^[0-9]{1,6}$/.test(input.RecordingDuration ?? "") ? Number(input.RecordingDuration) : 0;
      if (!ids || !rec.success || input.RecordingStatus !== "completed" || seconds < 1) return voiceResponse();
      try {
        const out = await step(ids, "voicemail", C.VOICE_VOICEMAIL_RECORD_ACTION, {
          callSid: ids.callSid, voicemailId: derivedId(ids.tenantId, ids.callSid, "voicemail"),
          recordingSid: rec.data, durationSeconds: Math.min(seconds, 600),
        });
        parseOrFail(C.voiceVoicemailResultSchema, out.result);
      } catch (err) { refusal(err); }
      return voiceResponse();
    },
  };
}
export type VoiceSession = ReturnType<typeof createVoiceSession>;
