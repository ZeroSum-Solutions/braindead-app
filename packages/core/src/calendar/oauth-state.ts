// G-1, G-2, G-8: signed OAuth state, pending grants, browser binding, PKCE, and watch channel token.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { connectGoogleCalendarInputSchema } from "@zs/contracts";
import { tryJson } from "../common.js";
import { anyHmacMatch } from "../delivery/http.js";

const [STATE_PREFIX, GRANT_PREFIX] = ["zgs1.", "zgg1."];
export const CONNECT_STATE_LIFETIME_MS = 600_000;
export const PENDING_GRANT_LIFETIME_MS = 600_000;
export const MAX_PENDING_GRANT_LENGTH = 3500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY_32 = /^[A-Za-z0-9_-]{43}$/;
export interface OAuthStateSecrets { readonly current: string; readonly previous?: string | undefined }
export interface OAuthState {
  readonly tenantId: string; readonly actorId: string; readonly resourceId: string;
  readonly connectionId: string; readonly browserBinding: string; readonly expiresAt: number;
}
export interface PendingGrant {
  readonly tenantId: string; readonly actorId: string; readonly resourceId: string; readonly connectionId: string;
  readonly accountEmail: string | null; readonly scope: string; readonly refreshTokenSealed: string; readonly expiresAt: number;
}
const sha256B64 = (s: string, enc: BufferEncoding = "utf8") => createHash("sha256").update(s, enc).digest("base64url");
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
  const parsed = tryJson(Buffer.from(body, "base64url").toString("utf8"));
  if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length !== arity) return null;
  const fields = parsed.value;
  if (!fields.slice(0, 4).every((id) => typeof id === "string" && UUID.test(id))) return null;
  const expiresAt = fields[arity - 1];
  return typeof expiresAt === "number" && Number.isSafeInteger(expiresAt) && expiresAt > now.getTime() ? fields : null;
}
export const signConnectState = (secret: string, s: OAuthState) => signTupleToken(STATE_PREFIX, secret, [
  s.tenantId.toLowerCase(), s.actorId.toLowerCase(), s.resourceId.toLowerCase(),
  s.connectionId.toLowerCase(), s.browserBinding, s.expiresAt,
]);
export function verifyConnectState(secrets: OAuthStateSecrets, token: string, now: Date): OAuthState | null {
  const f = verifyTupleToken(STATE_PREFIX, secrets, token, 600, 6, now);
  if (!f || typeof f[4] !== "string" || !KEY_32.test(f[4])) return null;
  return {
    tenantId: f[0] as string, actorId: f[1] as string, resourceId: f[2] as string,
    connectionId: f[3] as string, browserBinding: f[4], expiresAt: f[5] as number,
  };
}
export const pendingGrantId = (token: string) => sha256B64(token);
export const signPendingGrant = (secret: string, g: PendingGrant): string | null => {
  const token = signTupleToken(GRANT_PREFIX, secret, [
    g.tenantId.toLowerCase(), g.actorId.toLowerCase(), g.resourceId.toLowerCase(), g.connectionId.toLowerCase(),
    g.accountEmail, g.scope, g.refreshTokenSealed, g.expiresAt,
  ]);
  return token.length <= MAX_PENDING_GRANT_LENGTH ? token : null;
};
export function verifyPendingGrant(secrets: OAuthStateSecrets, token: string | undefined, now: Date): PendingGrant | null {
  const f = verifyTupleToken(GRANT_PREFIX, secrets, token, MAX_PENDING_GRANT_LENGTH, 8, now);
  if (!f) return null;
  const input = connectGoogleCalendarInputSchema.safeParse({
    connectionId: f[3], resourceId: f[2], accountEmail: f[4], scope: f[5], refreshTokenSealed: f[6],
  });
  return input.success ? { tenantId: f[0] as string, actorId: f[1] as string, ...input.data, expiresAt: f[7] as number } : null;
}
export const browserBindingFor = (key: string) => sha256B64(key, "ascii");
export const browserKeyMatches = (state: Pick<OAuthState, "browserBinding">, key: string | undefined) =>
  key !== undefined && KEY_32.test(key) && timingSafeEqual(Buffer.from(browserBindingFor(key)), Buffer.from(state.browserBinding));
export const pkceVerifier = (secret: string, connectionId: string) =>
  hmac(secret, `zgp1:${connectionId.toLowerCase()}`).toString("base64url");
export const pkceChallenge = (verifier: string) => sha256B64(verifier);
export const channelToken = (secret: string, channelId: string) =>
  hmac(secret, `zgc1:${channelId.toLowerCase()}`).toString("base64url");
export const verifyChannelToken = (secret: string, channelId: string, token: string | undefined) =>
  Boolean(token && KEY_32.test(token) && UUID.test(channelId))
  && timingSafeEqual(Buffer.from(token!), Buffer.from(channelToken(secret, channelId)));
