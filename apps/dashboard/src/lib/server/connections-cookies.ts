/**
 * Managed-tier connect cookies (connections.md C-4, C-5), scoped to /api/connections so the generic
 * proxy never sees them. Kept free of session/API imports so supabase.ts can clear them without a cycle.
 */
import { CONNECT_ATTEMPT_PATTERN, CONNECT_GRANT_PATTERN } from "@zs/contracts";
import { BROWSER_KEY_PATTERN, bindingOf, cookieHeader, cookieOf, namesGrant } from "./http";

export { bindingOf, namesGrant };

export const BROWSER_COOKIE = "zs-connect-browser"; export const ATTEMPT_COOKIE = "zs-connect-attempt";
export const GRANT_COOKIE = "zs-connect-grant";
export const CONNECTIONS_COOKIE_PATH = "/api/connections"; export const CONNECTIONS_COOKIE_MAX_AGE_SECONDS = 10 * 60;

// browser/attempt are Lax so the provider's cross-site redirect carries them; grant is Strict.
const SAME_SITE = { [BROWSER_COOKIE]: "lax", [ATTEMPT_COOKIE]: "lax", [GRANT_COOKIE]: "strict" } as const;
type CookieName = keyof typeof SAME_SITE;

export const browserKeyOf = (request: Request) => cookieOf(request, BROWSER_COOKIE, BROWSER_KEY_PATTERN);
export const attemptOf = (request: Request) => cookieOf(request, ATTEMPT_COOKIE, CONNECT_ATTEMPT_PATTERN);
export const grantOf = (request: Request) => cookieOf(request, GRANT_COOKIE, CONNECT_GRANT_PATTERN);

export const connectCookie = (name: CookieName, value: string, secure: boolean, maxAge = CONNECTIONS_COOKIE_MAX_AGE_SECONDS) =>
  cookieHeader(name, value, CONNECTIONS_COOKIE_PATH, SAME_SITE[name], secure, maxAge);
export const expiredConnectCookie = (name: CookieName, secure: boolean) => connectCookie(name, "", secure, 0);

/** Expires all three cookies unconditionally (they live under /api/connections, invisible to /api/sign-out). */
export const expiredConnectionCookies = (secure: boolean): string[] =>
  (Object.keys(SAME_SITE) as CookieName[]).map((name) => expiredConnectCookie(name, secure));
