// Inbound email routing (inbound-email.md IE-3, IE-4, IE-8, IE-12). Pure; no DB access.
import {
  contactEmailInputSchema, INBOUND_FROM_LIMIT, INBOUND_LOCAL_PART_PATTERN,
  INBOUND_RECIPIENT_LIMIT, INBOUND_SUBJECT_LIMIT, providerEmailIdSchema,
} from "@zs/contracts";
import { z } from "zod";

export const INBOUND_EMAIL_EVENT_TYPE = "email.received";
// No per-entry length: body limit bounds total size; odd entries past the 50 read must not reject the event.
const recipientsSchema = z.array(z.string()).max(1000).nullish().transform((list) => list ?? []);
export const inboundEmailEventSchema = z.object({
  type: z.literal(INBOUND_EMAIL_EVENT_TYPE),
  data: z.object({
    email_id: providerEmailIdSchema,
    from: z.unknown(), // Read only after routing so unrouted mail returns 200 (IE-4, IE-8).
    to: z.array(z.string()).max(1000), cc: recipientsSchema, bcc: recipientsSchema,
    received_for: recipientsSchema, subject: z.string().nullish(),
  }),
});
export type InboundEmailEvent = z.infer<typeof inboundEmailEventSchema>;
export interface RoutedRecipient { readonly handle: string; readonly replyRef: string | null }
export interface RecipientRouting { readonly recipients: readonly RoutedRecipient[]; readonly receivedForUnrouted: number }

export const addressOf = (entry: string): string => (/<([^<>]*)>\s*$/.exec(entry)?.[1] ?? entry).trim();
const splitAddress = (entry: string) => {
  const addr = addressOf(entry).toLowerCase(), at = addr.lastIndexOf("@");
  return at > 0 && at < addr.length - 1 ? { local: addr.slice(0, at), domain: addr.slice(at + 1) } : null;
};
/** IE-3: route up to 50 entries from to/cc/bcc at hub domain; received_for never routes (counted only). */
export function routeRecipients(event: InboundEmailEvent, domain: string): RecipientRouting {
  const hub = domain.toLowerCase();
  const read = [...event.data.to, ...event.data.cc, ...event.data.bcc].slice(0, INBOUND_RECIPIENT_LIMIT);
  const recipients: RoutedRecipient[] = [];
  for (const entry of read) {
    const parts = splitAddress(entry);
    const local = parts?.domain === hub ? INBOUND_LOCAL_PART_PATTERN.exec(parts.local) : null;
    if (local) recipients.push({ handle: local[1]!, replyRef: local[2] ?? null });
  }
  const seen = new Set(read.map((e) => addressOf(e).toLowerCase()));
  const receivedForUnrouted = new Set(event.data.received_for
    .map((e) => addressOf(e).toLowerCase()).filter((a) => splitAddress(a)?.domain === hub && !seen.has(a))).size;
  return { recipients, receivedForUnrouted };
}
/** IE-3: collapse duplicate tenants; first recipient with a replyRef wins, else first. */
export function collapseByTenant<T extends { readonly tenantId: string; readonly recipient: RoutedRecipient }>(
  routed: readonly T[],
): T[] {
  const chosen = new Map<string, T>();
  for (const r of routed) {
    const held = chosen.get(r.tenantId);
    if (!held || (held.recipient.replyRef === null && r.recipient.replyRef !== null)) chosen.set(r.tenantId, r);
  }
  return [...chosen.values()];
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Strip C0/C1 controls, NUL, and bidi overrides/isolates so inbox display cannot be reordered.
const CONTROL = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
function cut(text: string, limit: number): string {
  let out = "";
  for (const ch of text.replace(LONE_SURROGATE, "\uFFFD")) { if (out.length + ch.length > limit) break; out += ch; }
  return out;
}
/** IE-9/IE-19: normalized contact email when valid, else cleaned lowercase cut to 320. */
export function senderAddress(from: unknown): string | null {
  if (typeof from !== "string") return null;
  const address = addressOf(from.replace(CONTROL, "").replace(/[\u2028\u2029]/g, ""));
  const parsed = contactEmailInputSchema.safeParse(address);
  return parsed.success ? parsed.data : cut(address.trim().toLowerCase(), INBOUND_FROM_LIMIT) || null;
}
/** IE-12: single line up to 200 chars, or null when empty. */
export const inboundSubject = (subject: string | null | undefined): string | null =>
  subject == null ? null : cut(subject.replace(/[\r\n\u2028\u2029]+/g, " ").replace(CONTROL, ""), INBOUND_SUBJECT_LIMIT) || null;
