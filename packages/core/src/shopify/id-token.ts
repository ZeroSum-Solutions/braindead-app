// Connections C-21, S3: HS256 check for Shopify session (ID) tokens. Refusals return `{ ok: false }` only.
import { asRecord, verifyHmacTags } from "../connections/shared.js";

export const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/;
const MAX_TOKEN_BYTES = 8192, SKEW_SECONDS = 10, REFUSED = { ok: false } as const;

export interface IdTokenConfig {
  readonly clientId: string; readonly secrets: { readonly current: string; readonly previous?: string }; readonly now: () => Date;
}
export type IdTokenResult =
  | { readonly ok: true; readonly shopDomain: string; readonly jti: string; readonly expiresAt: Date; readonly userId: string }
  | { readonly ok: false };

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const decodeJson = (part: string): Record<string, unknown> | null => {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try { return asRecord(JSON.parse(Buffer.from(part, "base64url").toString("utf8"))) ?? null; } catch { return null; }
};

export function verifyIdToken(config: IdTokenConfig, token: string): IdTokenResult {
  const parts = token && Buffer.byteLength(token) <= MAX_TOKEN_BYTES ? token.split(".") : [];
  if (parts.length !== 3) return REFUSED;
  const [header, payload, signature] = parts as [string, string, string];
  if (decodeJson(header)?.alg !== "HS256") return REFUSED;
  if (!verifyHmacTags(config.secrets, `${header}.${payload}`, signature, "base64url", false)) return REFUSED;
  const claims = decodeJson(payload);
  if (!claims) return REFUSED;
  const { iss, dest, aud, sub, exp, nbf, jti } = claims;
  if (![iss, dest, aud, sub, jti].every(isStr) || !isNum(exp) || !isNum(nbf)) return REFUSED;
  const nowSec = Math.floor(config.now().getTime() / 1000), match = /^https:\/\/([^/]+)$/.exec(dest as string);
  if (aud !== config.clientId || exp + SKEW_SECONDS < nowSec || nbf - SKEW_SECONDS > nowSec) return REFUSED;
  if (!match || !SHOP_DOMAIN.test(match[1]!) || iss !== `${dest}/admin`) return REFUSED;
  if ((jti as string).length > 128 || (sub as string).length > 64) return REFUSED;
  return { ok: true, shopDomain: match[1]!, jti: jti as string, expiresAt: new Date(exp * 1000), userId: sub as string };
}
