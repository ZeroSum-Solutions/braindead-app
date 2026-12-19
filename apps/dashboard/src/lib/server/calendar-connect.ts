/** Google Calendar OAuth binding (google-calendar.md G-1, G-2): Lax browser key + Strict staged grant. */
import { parseCookieHeader } from "@supabase/ssr";
import { PENDING_GRANT_HEADER, PENDING_GRANT_PATTERN } from "@zs/contracts";
import {
  BROWSER_KEY_PATTERN, LANDING_HEADERS, bindJsonBody, cookieHeader, cookieOf,
  emptyNoStore, fetchOAuthOutcome, isRoute, landing, namesGrant,
} from "./http";
import { isHttps, jsonAnswer, reportSetupProblem, trustProxyFromEnv, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";

export { namesGrant };
export const CONNECT_COOKIE = "zs-calendar-connect"; export const GRANT_COOKIE = "zs-calendar-grant";
export const CONNECT_RETURN_PATH = "/account/connections";
const COOKIE_PATH = "/api"; const COOKIE_MAX_AGE_SECONDS = 10 * 60;
const REASON = /^[a-z_]{1,40}$/; const MAX_PARAM_LENGTH = 4096;
const CONNECT_START = ["v1", "calendar", "google", "connect"];
const GRANT_READERS = [["GET", ["v1", "calendar", "google", "pending"]], ["POST", ["v1", "calendar", "google", "confirm"]]] as const;
export const isConnectStart = (m: string, p: readonly string[]) => m === "POST" && isRoute(p, CONNECT_START);
export const readsPendingGrant = (m: string, p: readonly string[]) => GRANT_READERS.some(([v, r]) => v === m && isRoute(p, r));

const browserKeyOf = (req: Request) => cookieOf(req, CONNECT_COOKIE, BROWSER_KEY_PATTERN);
export const pendingGrantOf = (req: Request) => cookieOf(req, GRANT_COOKIE, PENDING_GRANT_PATTERN);
const calCookie = (name: typeof CONNECT_COOKIE | typeof GRANT_COOKIE, value: string, secure: boolean, maxAge: number) =>
  cookieHeader(name, value, COOKIE_PATH, name === GRANT_COOKIE ? "strict" : "lax", secure, maxAge);
export const expiredGrantCookie = (req: Request, trustProxy: boolean) => calCookie(GRANT_COOKIE, "", isHttps(req, trustProxy), 0);

/** Expires any calendar cookies present on the request (called at sign-out and on 401). */
export function expiredCalendarCookies(req: Request, secure: boolean): string[] {
  const names = new Set(parseCookieHeader(req.headers.get("cookie") ?? "").map((c) => c.name));
  return ([CONNECT_COOKIE, GRANT_COOKIE] as const).filter((n) => names.has(n)).map((n) => calCookie(n, "", secure, 0));
}

export function discardPendingGrant(req: Request, setup: LiveSetup | null): Response {
  if (!setup) return jsonAnswer(404, { error: { code: "NotFound", message: "Not found", details: {} } });
  const trustProxy = setup.ok ? setup.config.trustProxy : trustProxyFromEnv();
  if (req.method !== "DELETE") return jsonAnswer(405, { error: "method_not_allowed" }, { Allow: "DELETE" });
  if (!isSameOrigin(req, trustProxy)) return jsonAnswer(403, { error: "forbidden" });
  return emptyNoStore(204, [expiredGrantCookie(req, trustProxy)]);
}

export interface BoundStart { readonly body: Uint8Array<ArrayBuffer>; readonly cookie: string }
export function bindConnectStart(req: Request, bytes: Uint8Array, trustProxy: boolean): BoundStart | null {
  const bound = bindJsonBody(bytes, browserKeyOf(req));
  if (!bound) return null;
  return { body: bound.body, cookie: calCookie(CONNECT_COOKIE, bound.key, isHttps(req, trustProxy), COOKIE_MAX_AGE_SECONDS) };
}

const calLanding = (outcome: Record<string, string>, cookie?: string) =>
  landing(CONNECT_RETURN_PATH, outcome, cookie !== undefined ? [cookie] : []);

export async function completeGoogleConnect(req: Request, setup: LiveSetup | null): Promise<Response> {
  if (!setup) return jsonAnswer(404, { error: { code: "NotFound", message: "Not found", details: {} } }, LANDING_HEADERS);
  if (!setup.ok) { reportSetupProblem(setup.problem); return calLanding({ calendar: "error", reason: "unavailable" }); }
  const { config } = setup;
  const o = await fetchOAuthOutcome(req, {
    url: `${config.apiUrl}/oauth/google/callback`, queryNames: ["state", "code", "error"], maxLen: MAX_PARAM_LENGTH,
    param: "calendar", grantHeader: PENDING_GRANT_HEADER, grantPattern: PENDING_GRANT_PATTERN, invalidReason: "invalid_state",
    browserKey: browserKeyOf(req), validReason: (r) => REASON.test(r), fetch: config.fetch, timeoutMs: config.timeoutMs,
  });
  if (o.state === "confirm") {
    return calLanding({ calendar: o.state }, calCookie(GRANT_COOKIE, o.grant, isHttps(req, config.trustProxy), COOKIE_MAX_AGE_SECONDS));
  }
  return calLanding(o.state === "error" ? { calendar: o.state, reason: o.reason } : { calendar: o.state });
}
