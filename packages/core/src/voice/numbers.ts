// Operator voice number setup (T-10); shares the tenant's SMS number (T-7). Disclosures are append-only.
import { ValidationFailed, contactPhoneSchema, voiceDisclosureVersionSchema } from "@zs/contracts";
import type { Transaction } from "@zs/db";

export interface VoiceNumberSettings {
  readonly phoneNumber: string; readonly forwardTo: string; readonly ringSeconds: number;
  readonly textbackEnabled: boolean; readonly bookingUrl: string | null; readonly disclosureVersion: string | null;
}
export interface VoiceNumberInput {
  readonly tenantId: string; readonly forwardTo: string | null; readonly ringSeconds?: number;
  readonly textbackEnabled?: boolean; readonly bookingUrl?: string;
  readonly disclosure?: { readonly version: string; readonly text: string };
  readonly disclosureVersion?: string; readonly now: Date;
}
interface Row {
  phone_number: string; forward_to_e164: string; ring_seconds: number;
  textback_enabled: boolean; booking_url: string | null; disclosure_version: string | null;
}
const COLS = "phone_number, forward_to_e164, ring_seconds, textback_enabled, booking_url, disclosure_version";
const URL_RE = /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?([/?#][^\s<>"]*)?$/;
export const defaultDisclosure = (businessName: string): string =>
  `${businessName}: press 1 to get our booking link by text, or stay on the line to leave a message. `
  + "We will send one text. Message and data rates may apply. Reply STOP to opt out.";

export async function assignVoiceNumber(tx: Transaction, input: VoiceNumberInput): Promise<VoiceNumberSettings | null> {
  if (input.forwardTo === null) {
    await tx.query("DELETE FROM voice_numbers WHERE tenant_id=$1", [input.tenantId]);
    return null;
  }
  if (!contactPhoneSchema.safeParse(input.forwardTo).success)
    throw new ValidationFailed("The forward-to number must be E.164, like +15555550100");
  if (input.ringSeconds !== undefined && !(Number.isInteger(input.ringSeconds) && input.ringSeconds >= 5 && input.ringSeconds <= 45))
    throw new ValidationFailed("Ring seconds must be a whole number from 5 to 45");
  if (input.bookingUrl !== undefined && (!URL_RE.test(input.bookingUrl) || input.bookingUrl.length > 300))
    throw new ValidationFailed("The booking link must be an https URL of at most 300 characters");
  const sms = (await tx.query<{ phone_number: string }>(
    "SELECT phone_number FROM sms_numbers WHERE tenant_id=$1", [input.tenantId])).rows[0];
  if (!sms) throw new ValidationFailed("Assign the tenant an SMS number first (pnpm sms:number); the voice number is the same number");
  if (!(await tx.query("SELECT 1 FROM tenants WHERE tenant_id=$1", [input.tenantId])).rowCount)
    throw new ValidationFailed("Unknown tenant");
  let version = input.disclosureVersion;
  if (input.disclosure) {
    const { version: v, text } = input.disclosure;
    if (!voiceDisclosureVersionSchema.safeParse(v).success)
      throw new ValidationFailed("The disclosure version must be 1 to 40 letters, digits, dots, dashes or underscores");
    if (text.length < 1 || text.length > 1000) throw new ValidationFailed("The disclosure must be 1 to 1000 characters");
    const kept = await tx.query(`INSERT INTO voice_textback_disclosures (tenant_id,version,text,created_at)
      VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, version) DO NOTHING`, [input.tenantId, v, text, input.now]);
    if (!kept.rowCount && !(await tx.query(
      "SELECT 1 FROM voice_textback_disclosures WHERE tenant_id=$1 AND version=$2 AND text=$3", [input.tenantId, v, text])).rowCount)
      throw new ValidationFailed("That disclosure version already holds other wording; use a new version");
    version = v;
  }
  const cur = (await tx.query<Row>(`SELECT ${COLS} FROM voice_numbers WHERE tenant_id=$1 FOR UPDATE`, [input.tenantId])).rows[0];
  const next = {
    ringSeconds: input.ringSeconds ?? cur?.ring_seconds ?? 20, enabled: input.textbackEnabled ?? cur?.textback_enabled ?? false,
    bookingUrl: input.bookingUrl ?? cur?.booking_url ?? null, version: version ?? cur?.disclosure_version ?? null,
  };
  if (next.enabled && (next.bookingUrl === null || next.version === null))
    throw new ValidationFailed("Turning the text-back on needs a booking link and a disclosure version");
  const r = (await tx.query<Row>(
    `INSERT INTO voice_numbers (tenant_id,phone_number,forward_to_e164,ring_seconds,textback_enabled,
       booking_url,disclosure_version,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
     ON CONFLICT (tenant_id) DO UPDATE SET phone_number=EXCLUDED.phone_number,forward_to_e164=EXCLUDED.forward_to_e164,
       ring_seconds=EXCLUDED.ring_seconds,textback_enabled=EXCLUDED.textback_enabled,booking_url=EXCLUDED.booking_url,
       disclosure_version=EXCLUDED.disclosure_version,updated_at=EXCLUDED.updated_at RETURNING ${COLS}`,
    [input.tenantId, sms.phone_number, input.forwardTo, next.ringSeconds,
      next.enabled, next.bookingUrl, next.version, input.now])).rows[0]!;
  return { phoneNumber: r.phone_number, forwardTo: r.forward_to_e164, ringSeconds: r.ring_seconds,
    textbackEnabled: r.textback_enabled, bookingUrl: r.booking_url, disclosureVersion: r.disclosure_version };
}
