// M5 Activepieces keys (W-5, W-6, W-9): derived secrets & Standard Webhooks HMAC-SHA-256; nothing secret is stored.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface AutomationKeySecrets {
  readonly current: string;
  readonly previous?: string | undefined; // Key-rotation grace (W-6).
}
export interface SecretVersions {
  readonly secretVersion: number;
  readonly previousVersion: number | null;
}
export interface AutomationTokenRef {
  readonly tenantId: string;
  readonly tokenId: string;
}

const keys = (s: AutomationKeySecrets) => (s.previous !== undefined ? [s.current, s.previous] : [s.current]);
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data);

export const webhookSigningSecret = (key: string, tenantId: string, endpointId: string, version: number): string =>
  `whsec_${hmac(key, `zsw1:${tenantId.toLowerCase()}:${endpointId.toLowerCase()}:${version}`).digest("base64")}`;

export const signWebhookBody = (secret: string, id: string, timestampSeconds: number, body: string): string =>
  `v1,${hmac(Buffer.from(secret.slice(6), "base64"), `${id}.${timestampSeconds}.`).update(body).digest("base64")}`;

export function signingSecrets(secrets: AutomationKeySecrets, tenantId: string, endpointId: string, versions: SecretVersions): string[] {
  const out = keys(secrets).flatMap((key) => {
    const cur = webhookSigningSecret(key, tenantId, endpointId, versions.secretVersion);
    return versions.previousVersion !== null ? [cur, webhookSigningSecret(key, tenantId, endpointId, versions.previousVersion)] : [cur];
  });
  return [...new Set(out)];
}

export const webhookSignatureHeader = (secrets: readonly string[], id: string, timestampSeconds: number, body: string): string =>
  secrets.map((secret) => signWebhookBody(secret, id, timestampSeconds, body)).join(" ");

// W-9: `zsap1_` + 86 base64url chars (tenant UUID + token UUID + 32-byte HMAC tag), checked before any DB work.
const TOKEN_PREFIX = "zsap1_";
const TOKEN_PATTERN = /^zsap1_[A-Za-z0-9_-]{86}$/;
const uuidBytes = (uuid: string) => Buffer.from(uuid.replaceAll("-", ""), "hex");
const uuidText = (b: Buffer) => {
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const tokenTag = (key: string, tenantId: string, tokenId: string) => hmac(key, `zsap1:${tenantId}:${tokenId}`).digest();

export function signAutomationToken(key: string, ref: AutomationTokenRef): string {
  const tenantId = ref.tenantId.toLowerCase();
  const tokenId = ref.tokenId.toLowerCase();
  return TOKEN_PREFIX + Buffer.concat([uuidBytes(tenantId), uuidBytes(tokenId), tokenTag(key, tenantId, tokenId)]).toString("base64url");
}

export function verifyAutomationToken(secrets: AutomationKeySecrets, token: string): AutomationTokenRef | null {
  if (!TOKEN_PATTERN.test(token)) return null;
  const encoded = token.slice(TOKEN_PREFIX.length);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== encoded) return null;
  const tenantId = uuidText(bytes.subarray(0, 16));
  const tokenId = uuidText(bytes.subarray(16, 32));
  const given = bytes.subarray(32);
  return keys(secrets).some((key) => timingSafeEqual(given, tokenTag(key, tenantId, tokenId))) ? { tenantId, tokenId } : null;
}
