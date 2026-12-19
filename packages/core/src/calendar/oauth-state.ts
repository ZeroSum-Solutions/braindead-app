// G-1, G-2, G-8: signed OAuth state, browser binding, PKCE, and watch channel token.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { anyHmacMatch } from "../delivery/http.js";

const PREFIX = "zgs1.";
export const CONNECT_STATE_LIFETIME_MS = 600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_32 = /^[A-Za-z0-9_-]{43}$/;
export interface OAuthStateSecrets { readonly current: string; readonly previous?: string | undefined }
export interface OAuthState {
  readonly tenantId: string; readonly actorId: string; readonly resourceId: string;
  readonly connectionId: string; readonly browserBinding: string; readonly expiresAt: number;
}

const hmac = (secret: string, input: string) => createHmac("sha256", secret).update(input).digest();

/** Shared signed JSON-tuple token helper for OAuth state and pending grants (prefix is signed). */
export function signTupleToken(prefix: string, secret: string, fields: readonly unknown[]): string {
  const body = Buffer.from(JSON.stringify(fields)).toString("base64url");
  return `${prefix}${body}.${hmac(secret, `${prefix}${body}`).toString("base64url")}`;
}
export function verifyTupleToken(
  prefix: string, secrets: OAuthStateSecrets, token: string | undefined, maxLen: number, arity: number, now: Date,
): unknown[] | null {
  if (!token || token.length > maxLen || !token.startsWith(prefix)) return null;
  const parts = token.slice(prefix.length).split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]!) || !KEY_32.test(parts[1]!)) return null;
  const [body, given] = [parts[0]!, Buffer.from(parts[1]!, "base64url")];
  if (given.toString("base64url") !== parts[1] || !anyHmacMatch(given, secrets, (s) => hmac(s, `${prefix}${body}`))) return null;
  let fields: unknown;
  try { fields = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  if (!Array.isArray(fields) || fields.length !== arity) return null;
  if (!fields.slice(0, 4).every((id) => typeof id === "string" && UUID.test(id))) return null;
  const expiresAt = fields[arity - 1];
  return typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > now.getTime() ? fields : null;
}

export const signConnectState = (secret: string, s: OAuthState) => signTupleToken(PREFIX, secret, [
  s.tenantId.toLowerCase(), s.actorId.toLowerCase(), s.resourceId.toLowerCase(),
  s.connectionId.toLowerCase(), s.browserBinding, s.expiresAt,
]);
export function verifyConnectState(secrets: OAuthStateSecrets, token: string, now: Date): OAuthState | null {
  const f = verifyTupleToken(PREFIX, secrets, token, 600, 6, now);
  if (!f || typeof f[4] !== "string" || !KEY_32.test(f[4])) return null;
  return {
    tenantId: f[0] as string, actorId: f[1] as string, resourceId: f[2] as string,
    connectionId: f[3] as string, browserBinding: f[4], expiresAt: f[5] as number,
  };
}
export const browserBindingFor = (key: string) => createHash("sha256").update(key, "ascii").digest("base64url");
export const browserKeyMatches = (state: Pick<OAuthState, "browserBinding">, key: string | undefined) =>
  key !== undefined && KEY_32.test(key) && timingSafeEqual(Buffer.from(browserBindingFor(key)), Buffer.from(state.browserBinding));
export const pkceVerifier = (secret: string, connectionId: string) =>
  hmac(secret, `zgp1:${connectionId.toLowerCase()}`).toString("base64url");
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
export const channelToken = (secret: string, channelId: string) =>
  hmac(secret, `zgc1:${channelId.toLowerCase()}`).toString("base64url");
export const verifyChannelToken = (secret: string, channelId: string, token: string | undefined) =>
  Boolean(token && KEY_32.test(token) && UUID.test(channelId))
  && timingSafeEqual(Buffer.from(token!), Buffer.from(channelToken(secret, channelId)));
