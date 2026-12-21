// M5 Resend webhooks (resend.md R-7, R-8): Standard Webhooks HMAC-SHA-256 verification.
import { createHmac } from "node:crypto";
import { z } from "zod";
import { tryJson } from "../common.js";
import { anyHmacMatch } from "./http.js";

export const RESEND_WEBHOOK_TOLERANCE_MS = 300_000;
const [SECRET_RE, ID_RE] = [/^whsec_[A-Za-z0-9+/]+={0,2}$/, /^[A-Za-z0-9_-]{1,150}$/];
export const resendWebhookSecretSchema = z.string().max(200)
  .refine((v) => SECRET_RE.test(v), "A Resend webhook secret looks like whsec_ followed by base64")
  .refine((v) => Buffer.from(v.slice(6), "base64").length >= 24, "Resend webhook secret is too short");
export interface ResendWebhookSecrets { readonly current: string; readonly previous?: string | undefined }
export interface ResendWebhookHeaders {
  readonly id: string | undefined; readonly timestamp: string | undefined; readonly signature: string | undefined;
}
export type ResendWebhookVerification =
  | { readonly ok: true; readonly id: string; readonly payload: unknown }
  | { readonly ok: false; readonly reason: "missing_headers" | "bad_timestamp" | "stale" | "bad_signature" | "bad_json" };

const sign = (secret: string, signed: Buffer) =>
  createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(signed).digest();
export const signResendWebhook = (secret: string, id: string, ts: number, body: string | Uint8Array): string =>
  `v1,${sign(secret, Buffer.concat([Buffer.from(`${id}.${ts}.`), Buffer.from(body)])).toString("base64")}`;
export function verifyResendWebhook(input: {
  readonly secrets: ResendWebhookSecrets; readonly headers: ResendWebhookHeaders;
  readonly body: Uint8Array; readonly now: Date; readonly toleranceMs?: number;
}): ResendWebhookVerification {
  const { id, timestamp, signature } = input.headers;
  if (!id || !timestamp || !signature || !ID_RE.test(id) || signature.length > 4096)
    return { ok: false, reason: "missing_headers" };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: "bad_timestamp" };
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(input.body)]);
  const valid = signature.split(" ").some((entry) => {
    const i = entry.indexOf(",");
    return i > 0 && entry.slice(0, i) === "v1"
      && anyHmacMatch(Buffer.from(entry.slice(i + 1), "base64"), input.secrets, (s) => sign(s, signed));
  });
  if (!valid) return { ok: false, reason: "bad_signature" };
  if (Math.abs(input.now.getTime() - Number(timestamp) * 1000) > (input.toleranceMs ?? RESEND_WEBHOOK_TOLERANCE_MS))
    return { ok: false, reason: "stale" };
  const parsed = tryJson(Buffer.from(input.body).toString("utf8"));
  return parsed.ok ? { ok: true, id, payload: parsed.value } : { ok: false, reason: "bad_json" };
}
const tagVal = z.string().max(256);
export const resendEmailEventSchema = z.object({
  type: z.string().min(1).max(100),
  data: z.object({
    email_id: z.string().min(1).max(500),
    to: z.union([z.string().max(320).transform((t) => [t]), z.array(z.string().max(320)).max(50)]),
    tags: z.union([
      z.record(tagVal, tagVal),
      z.array(z.object({ name: tagVal, value: tagVal })).max(50).transform((ts) => Object.fromEntries(ts.map((t) => [t.name, t.value]))),
    ]).nullish(),
    bounce: z.object({ type: z.string().max(100).nullish() }).nullish(),
  }),
});
export const RESEND_SUPPRESSION_EVENT_TYPES: ReadonlySet<string> = new Set(["email.bounced", "email.complained", "email.suppressed"]);
export type ResendEmailEvent = z.infer<typeof resendEmailEventSchema>;
const DIRECT_REASON: Readonly<Record<string, "bounce" | "complaint">> = {
  "email.complained": "complaint", "email.suppressed": "bounce",
};
export function resendSuppressionReason(ev: ResendEmailEvent): { reason: "bounce" | "complaint" } | { ignored: string } {
  if (Object.hasOwn(DIRECT_REASON, ev.type)) return { reason: DIRECT_REASON[ev.type]! };
  if (ev.type !== "email.bounced") return { ignored: "no_suppression" };
  const t = ev.data.bounce?.type?.toLowerCase();
  return t === undefined || t === "permanent" ? { reason: "bounce" } : { ignored: "bounce_not_permanent" };
}
