/** Per-request Supabase Auth client backed by httpOnly SameSite=Strict cookies (Secure over https). */
import { createServerClient, parseCookieHeader, serializeCookieHeader, type CookieOptions } from "@supabase/ssr";
import { isAuthRetryableFetchError, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { expiredCalendarCookies } from "./calendar-connect";
import { expiredConnectionCookies } from "./connections-cookies";
import { demoErrorBody } from "../api/errors";
import { memberKey, OPENED_FOR_HEADER, OTHER_SIGN_IN } from "../opened-for";
import { API_HEADERS, EMPTY_STATUSES, apiReply, copyHeaders, parseJsonObject, withCookies } from "./http";
import { isHttps, jsonAnswer, reportSetupProblem, type LiveConfig, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";

export const AUTH_COOKIE = "zs-auth";
/** Retired pilot cookie: never trusted, always expired when seen. */
export const PILOT_COOKIE = "zs_dashboard_session";
const isAuthCookie = (name: string) => name === AUTH_COOKIE || name.startsWith(`${AUTH_COOKIE}.`) || name.startsWith(`${AUTH_COOKIE}-`);

export const expiredCookies = (req: Request, secure: boolean): string[] => [
  ...parseCookieHeader(req.headers.get("cookie") ?? "").filter((c) => isAuthCookie(c.name) || c.name === PILOT_COOKIE)
    .map((c) => serializeCookieHeader(c.name, "", { path: "/", sameSite: "strict", httpOnly: true, secure, maxAge: 0 })),
  ...expiredCalendarCookies(req, secure), ...expiredConnectionCookies(secure),
];
export const hasSessionCookie = (req: Request) => parseCookieHeader(req.headers.get("cookie") ?? "").some((c) => isAuthCookie(c.name));

export interface AuthContext {
  readonly client: SupabaseClient; readonly hadSession: boolean;
  clearAll(): void; checkpoint(): () => void; finish(response: Response): Response;
}
export function authFor(req: Request, config: LiveConfig): AuthContext {
  const forced: CookieOptions = { path: "/", sameSite: "strict", httpOnly: true, secure: isHttps(req, config.trustProxy) };
  const sent = parseCookieHeader(req.headers.get("cookie") ?? "");
  const jar = new Map(sent.filter((c) => isAuthCookie(c.name)).map((c) => [c.name, c.value ?? ""]));
  const writes = new Map<string, string>(), headers: Record<string, string> = {};
  const expire = (name: string) => { writes.set(name, serializeCookieHeader(name, "", { ...forced, maxAge: 0 })); jar.delete(name); };
  const hadPilot = sent.some((c) => c.name === PILOT_COOKIE);
  if (hadPilot) writes.set(PILOT_COOKIE, serializeCookieHeader(PILOT_COOKIE, "", { ...forced, maxAge: 0 }));
  const client = createServerClient(config.supabaseUrl, config.supabaseAnonKey, {
    cookieOptions: { name: AUTH_COOKIE, ...forced },
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll(cookies, cacheHeaders) {
        for (const { name, value, options } of cookies) {
          writes.set(name, serializeCookieHeader(name, value, { ...options, ...forced }));
          if (value && options.maxAge !== 0) jar.set(name, value); else jar.delete(name);
        }
        Object.assign(headers, cacheHeaders);
      },
    },
    global: { fetch: config.fetch ?? fetch },
  });
  return {
    client, hadSession: hadPilot || jar.size > 0,
    clearAll() {
      for (const name of [...jar.keys()]) expire(name);
      for (const c of [...expiredCalendarCookies(req, forced.secure ?? false), ...expiredConnectionCookies(forced.secure ?? false)]) {
        writes.set(c.slice(0, c.indexOf("=")), c);
      }
    },
    checkpoint() {
      const [savedJar, savedWrites] = [new Map(jar), new Map(writes)];
      return () => {
        jar.clear(); writes.clear();
        for (const [k, v] of savedJar) jar.set(k, v);
        for (const [k, v] of savedWrites) writes.set(k, v);
      };
    },
    finish(res) {
      for (const cookie of writes.values()) res.headers.append("Set-Cookie", cookie);
      for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
      return res;
    },
  };
}

export type SessionLookup = { status: "signed_in"; session: Session } | { status: "signed_out" } | { status: "unavailable" };
export async function lookupSession(auth: AuthContext): Promise<SessionLookup> {
  const { data, error } = await auth.client.auth.getSession();
  return data.session ? { status: "signed_in", session: data.session }
    : error && isAuthRetryableFetchError(error) ? { status: "unavailable" } : { status: "signed_out" };
}

/** Whom the API will act for with this token. The API verifies the token; this only compares it with what the tab says. */
/** Refuses a tab that was opened for another person or company than the one signed in now. The same person without a
 *  company any more passes: the API says what that means. */
export function refuseOtherTab(req: Request, auth: AuthContext, accessToken: string): Response | null {
  const openedFor = req.headers.get(OPENED_FOR_HEADER);
  if (openedFor === null) return null;
  const claims = parseJsonObject(Buffer.from(accessToken.split(".")[1] ?? "", "base64url"));
  const [userId, tenantId] = [claims?.sub, (claims?.app_metadata as { tenant_id?: unknown } | undefined)?.tenant_id];
  const same = typeof tenantId === "string" ? openedFor === memberKey({ tenantId, userId: String(userId) }) : openedFor.endsWith(`/${String(userId)}`);
  return same ? null : auth.finish(jsonAnswer(401, demoErrorBody("Unauthorized", { reason: OTHER_SIGN_IN }), API_HEADERS));
}

export interface LiveSession { readonly config: LiveConfig; readonly auth: AuthContext; readonly bearer: string; readonly secure: boolean }
export async function requireLiveSession(
  req: Request, setup: LiveSetup | null, opts?: string | { missing?: number; check?: () => Response | null },
): Promise<LiveSession | Response> {
  const cfg: { method?: string; missing?: number; check?: () => Response | null } =
    typeof opts === "string" ? { method: opts } : (opts ?? {});
  if (!setup) return cfg.missing === 503 ? apiReply(503, "Internal") : apiReply(404, "NotFound");
  if (!setup.ok) { reportSetupProblem(setup.problem); return apiReply(503, "Internal"); }
  const { config } = setup;
  if (cfg.method !== undefined && req.method !== cfg.method) return apiReply(405, "NotFound", { Allow: cfg.method });
  const refused = cfg.check?.();
  if (refused) return refused;
  if (!isSameOrigin(req, config.trustProxy)) return apiReply(403, "Forbidden");
  const auth = authFor(req, config), lookup = await lookupSession(auth);
  if (lookup.status === "unavailable") return auth.finish(apiReply(502, "Internal"));
  if (lookup.status === "signed_out") return auth.finish(apiReply(401, "Unauthorized"));
  const other = refuseOtherTab(req, auth, lookup.session.access_token);
  if (other) return other;
  return { config, auth, bearer: lookup.session.access_token, secure: isHttps(req, config.trustProxy) };
}

export const withLiveSession = async (
  req: Request, setup: LiveSetup | null, opts: string | { missing?: number; check?: () => Response | null },
  fn: (ctx: LiveSession) => Response | Promise<Response>,
) => { const ctx = await requireLiveSession(req, setup, opts); return ctx instanceof Response ? ctx : fn(ctx); };

/** Relays an upstream API response safely; clears session cookies on 401. */
export async function relayResponse(
  upstream: Response, auth: AuthContext, headerNames: readonly string[], cookies: readonly string[] = [],
): Promise<Response> {
  if (upstream.status === 401) auth.clearAll();
  const headers = new Headers(API_HEADERS);
  copyHeaders(upstream.headers, headers, headerNames);
  const body = EMPTY_STATUSES.has(upstream.status) ? null : await upstream.arrayBuffer();
  return auth.finish(withCookies(new Response(body, { status: upstream.status, headers }), cookies));
}
