// M3d delivery policy (delivery.md D-5, D-6, D-9): pricing, SMS segments, digest, consent.
import { createHash } from "node:crypto";
import type { DeliveryChannel, DeliveryFinalReason, DeliveryPurpose } from "@zs/contracts";
import { isHardSuppressed } from "../outreach/hard-suppression.js";

const GSM_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡" +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM_EXTENDED = new Set("^{}\\[~]|€\f");

export function smsSegments(text: string): number {
  let septets = 0;
  for (const ch of text) {
    if (GSM_BASIC.has(ch)) septets += 1;
    else if (GSM_EXTENDED.has(ch)) septets += 2;
    else return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
  }
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

export interface DeliveryPricing { readonly currency: string; readonly email: number; readonly smsSegment: number }
export const deliveryPrice = (pricing: DeliveryPricing, channel: DeliveryChannel, text: string): number =>
  channel === "email" ? pricing.email : pricing.smsSegment * smsSegments(text);

export interface DigestContent {
  readonly messageId: string; readonly contactId: string; readonly channel: DeliveryChannel;
  readonly purpose: DeliveryPurpose; readonly subject: string | null; readonly body: string;
  readonly destination?: string | null;
}
export const deliveryContentDigest = (c: DigestContent): string =>
  createHash("sha256")
    .update(JSON.stringify([
      "zs-delivery-v2", c.messageId, c.contactId, c.channel, c.purpose, c.subject, c.body, c.destination ?? null,
    ])).digest("hex");

export type ConsentStatus = "granted" | "denied" | null;
export const VOICE_CONSENT_SOURCE_PREFIX = "twilio-voice:";
export const isVoiceGrant = (src: string | null | undefined) => typeof src === "string" && src.startsWith(VOICE_CONSENT_SOURCE_PREFIX);

export function consentBlock(input: {
  readonly channel: DeliveryChannel; readonly purpose: DeliveryPurpose; readonly consent: ConsentStatus;
  readonly suppressed: boolean; readonly source?: string | null; readonly address?: string | null; readonly name?: string | null;
}): DeliveryFinalReason | null {
  const mkt = input.purpose === "marketing";
  if (input.suppressed || (mkt && input.channel === "email" && input.address
    && isHardSuppressed({ email: input.address, name: input.name ?? null }))) return "suppressed";
  if (input.consent === "denied") return "consent_denied";
  if (mkt && input.consent === "granted" && isVoiceGrant(input.source)) return "consent_missing";
  return (mkt || input.channel === "sms") && input.consent !== "granted" ? "consent_missing" : null;
}

export const usableEmail = (addr: string | null): string | null => (addr && !/[@.]invalid$/i.test(addr) ? addr : null);
export const channelDestination = (
  channel: DeliveryChannel, c: { readonly normalized_email: string | null; readonly e164_phone: string | null },
): string | null => (channel === "email" ? usableEmail(c.normalized_email) : c.e164_phone);
export const backoffMs = (attempt: number, baseMs: number, maxMs: number): number =>
  Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
