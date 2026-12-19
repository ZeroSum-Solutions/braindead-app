// Unsubscribe tokens (delivery.md D-9): tenant + delivery signed with HMAC-SHA-256.
import { createHmac } from "node:crypto";
import { anyHmacMatch } from "./http.js";

const PREFIX = "zsu1_";
export interface UnsubscribeSecrets { readonly current: string; readonly previous?: string | undefined }
export interface UnsubscribeRef { readonly tenantId: string; readonly deliveryId: string }

const uuidBytes = (u: string) => Buffer.from(u.replaceAll("-", ""), "hex");
const uuidText = (b: Buffer) => {
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const tag = (secret: string, t: string, d: string) =>
  createHmac("sha256", secret).update(`zsu1:${t}:${d}`).digest().subarray(0, 16);

export function signUnsubscribeToken(secret: string, ref: UnsubscribeRef): string {
  const [t, d] = [ref.tenantId.toLowerCase(), ref.deliveryId.toLowerCase()];
  return PREFIX + Buffer.concat([uuidBytes(t), uuidBytes(d), tag(secret, t, d)]).toString("base64url");
}

export function verifyUnsubscribeToken(secrets: UnsubscribeSecrets, token: string): UnsubscribeRef | null {
  if (!/^zsu1_[A-Za-z0-9_-]{64}$/.test(token)) return null;
  const raw = token.slice(PREFIX.length);
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 48 || bytes.toString("base64url") !== raw) return null;
  const [t, d] = [uuidText(bytes.subarray(0, 16)), uuidText(bytes.subarray(16, 32))];
  return anyHmacMatch(bytes.subarray(32), secrets, (s) => tag(s, t, d)) ? { tenantId: t, deliveryId: d } : null;
}
