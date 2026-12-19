// Connections C-4, C-5: stateless HMAC-signed attempt (zca1) and grant (zcg1) tokens (prefix inside MAC).
import { createHash, createHmac } from "node:crypto";
import { normalizeAccountLabel, shopDomainSchema, toolkitSchema } from "@zs/contracts";
import { browserKeyMatches, type OAuthStateSecrets } from "../calendar/oauth-state.js";
import { KEY_32_RE, MINUTE, UUID_RE, verifyHmacTags } from "./shared.js";

export type { OAuthStateSecrets as ConnectionStateSecrets } from "../calendar/oauth-state.js";

const ATTEMPT_PREFIX = "zca1.", GRANT_PREFIX = "zcg1.";
export const CONNECT_ATTEMPT_LIFETIME_MS = 10 * MINUTE, CONNECT_GRANT_LIFETIME_MS = 10 * MINUTE;
export const MAX_CONNECT_GRANT_LENGTH = 3500;
const MAX_ATTEMPT_LENGTH = 1800;

export interface ConnectAttempt {
  readonly tenantId: string; readonly actorId: string; readonly toolkit: string; readonly attemptId: string;
  readonly connectionId: string; readonly composioAccountId: string; readonly authConfigId: string;
  readonly browserHash: string; readonly expiresAt: number;
}
export interface ConnectGrant extends ConnectAttempt {
  readonly accountDomain: string; readonly externalAccountId: string; readonly accountLabel: string;
}

const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);
const isText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= max * 4 && [...v].length <= max;
const live = (v: unknown, now: Date): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > now.getTime();
const sign = (prefix: string, secret: string, fields: readonly unknown[]): string => {
  const body = Buffer.from(JSON.stringify(fields)).toString("base64url");
  return `${prefix}${body}.${createHmac("sha256", secret).update(`${prefix}${body}`).digest("base64url")}`;
};
function open(prefix: string, secrets: OAuthStateSecrets, token: string | undefined, maxLen: number): unknown[] | null {
  if (token === undefined || token.length > maxLen || !token.startsWith(prefix)) return null;
  const parts = token.slice(prefix.length).split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]!)) return null;
  if (!verifyHmacTags(secrets, `${prefix}${parts[0]!}`, parts[1]!, "base64url")) return null;
  try {
    const fields: unknown = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    return Array.isArray(fields) ? fields : null;
  } catch { return null; }
}
const attemptBase = (a: ConnectAttempt) =>
  [a.tenantId, a.actorId, a.toolkit, a.attemptId, a.connectionId, a.composioAccountId, a.authConfigId, a.browserHash];
function parseBase(f: readonly unknown[], expiresAt: unknown, now: Date): ConnectAttempt | null {
  const [tenantId, actorId, toolkit, attemptId, connectionId, composioAccountId, authConfigId, browserHash] = f;
  if (![tenantId, actorId, attemptId, connectionId].every(isUuid)) return null;
  if (typeof toolkit !== "string" || !toolkitSchema.safeParse(toolkit).success) return null;
  if (!isText(composioAccountId, 128) || !isText(authConfigId, 128)) return null;
  if (typeof browserHash !== "string" || !KEY_32_RE.test(browserHash) || !live(expiresAt, now)) return null;
  return {
    tenantId: tenantId as string, actorId: actorId as string, toolkit, attemptId: attemptId as string,
    connectionId: connectionId as string, composioAccountId, authConfigId, browserHash, expiresAt,
  };
}

export const signConnectAttempt = (secret: string, attempt: ConnectAttempt): string =>
  sign(ATTEMPT_PREFIX, secret, [...attemptBase(attempt), attempt.expiresAt]);
export const verifyConnectAttempt = (secrets: OAuthStateSecrets, token: string | undefined, now: Date): ConnectAttempt | null => {
  const f = open(ATTEMPT_PREFIX, secrets, token, MAX_ATTEMPT_LENGTH);
  return f?.length === 9 ? parseBase(f, f[8], now) : null;
};
export const attemptBrowserMatches = (attempt: Pick<ConnectAttempt, "browserHash">, browserKey: string | undefined): boolean =>
  browserKeyMatches({ browserBinding: attempt.browserHash }, browserKey);
export const signConnectGrant = (secret: string, grant: ConnectGrant): string | null => {
  const token = sign(GRANT_PREFIX, secret, [
    ...attemptBase(grant), grant.accountDomain, grant.externalAccountId, grant.accountLabel, grant.expiresAt,
  ]);
  return token.length <= MAX_CONNECT_GRANT_LENGTH ? token : null;
};
export function verifyConnectGrant(secrets: OAuthStateSecrets, token: string | undefined, now: Date): ConnectGrant | null {
  const f = open(GRANT_PREFIX, secrets, token, MAX_CONNECT_GRANT_LENGTH);
  if (f?.length !== 12) return null;
  const base = parseBase(f, f[11], now);
  const [, , , , , , , , accountDomain, externalAccountId, accountLabel] = f;
  if (!base || !isText(externalAccountId, 64) || !isText(accountLabel, 120)) return null;
  if (typeof accountDomain !== "string" || !shopDomainSchema.safeParse(accountDomain).success) return null;
  if (normalizeAccountLabel(accountLabel) !== accountLabel) return null;
  return { ...base, accountDomain, externalAccountId, accountLabel };
}
export const connectGrantId = (token: string): string => createHash("sha256").update(token, "utf8").digest("base64url");
export const connectIdempotencyKey = (connectionId: string): string => `connect:${connectionId.toLowerCase()}`;
