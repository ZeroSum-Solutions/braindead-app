/**
 * Managed-tier connect flow (connections.md C-4, C-5). Attempt and grant tokens live only in httpOnly
 * cookies under /api/connections (connections-cookies.ts) and reach the API as headers set here.
 */
import {
  CONNECT_ATTEMPT_HEADER, CONNECT_ATTEMPT_PATTERN, CONNECT_GRANT_HEADER,
  CONNECT_GRANT_PATTERN, connectConnectionResponseSchema, connectErrorReasonSchema, toolkitSchema,
} from "@zs/contracts";
import { type BodyTiming } from "./body";
import {
  ATTEMPT_COOKIE, BROWSER_COOKIE, GRANT_COOKIE, attemptOf, browserKeyOf, connectCookie, expiredConnectCookie, grantOf, namesGrant,
} from "./connections-cookies";
import {
  API_HEADERS, LANDING_HEADERS, apiReply, bindJsonBody, emptyNoStore, fetchOAuthOutcome, fetchUpstream, landing, readJsonBody, withCookies,
} from "./http";
import { isHttps, jsonAnswer, reportSetupProblem, trustProxyFromEnv, type LiveConfig, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";
import { relayResponse, requireLiveSession, type LiveSession } from "./supabase";

export const CONNECTIONS_RETURN_PATH = "/account/connections";
const MAX_PARAM_LENGTH = 2048; const UNAVAILABLE = "unavailable"; const RELAY_HEADERS = ["content-type", "retry-after"];
const ATTEMPT_STANDS = new Set(["attempt_changed", "rate_limited", "provider_unavailable", UNAVAILABLE]);

const callApi = (ctx: LiveSession, path: string, method: string, extra: Record<string, string> = {}, body?: Uint8Array<ArrayBuffer>) =>
  fetchUpstream(`${ctx.config.apiUrl}${path}`, {
    method, headers: new Headers({ Authorization: `Bearer ${ctx.bearer}`, Accept: "application/json", ...extra }),
    ...(body ? { body } : {}),
  }, ctx.config.fetch, ctx.config.timeoutMs);
const withIdem = (req: Request, base: Record<string, string>): Record<string, string> => {
  const key = req.headers.get("idempotency-key");
  return key !== null ? { ...base, "Idempotency-Key": key } : base;
};
const dropAll = (secure: boolean) => [expiredConnectCookie(GRANT_COOKIE, secure), expiredConnectCookie(ATTEMPT_COOKIE, secure)];
const relayApi = async (
  ctx: LiveSession, path: string, method: string, headers: Record<string, string>,
  body?: Uint8Array<ArrayBuffer>, cookies?: (u: Response) => string[],
) => {
  const upstream = await callApi(ctx, path, method, headers, body);
  return upstream ? relayResponse(upstream, ctx.auth, RELAY_HEADERS, cookies?.(upstream)) : ctx.auth.finish(apiReply(502, "Internal"));
};

export async function startManagedConnect(
  req: Request, setup: LiveSetup | null, toolkit: string, timing: BodyTiming = {},
): Promise<Response> {
  const ctx = await requireLiveSession(req, setup, "POST");
  if (ctx instanceof Response) return ctx;
  if (!toolkitSchema.safeParse(toolkit).success) return ctx.auth.finish(apiReply(404, "NotFound"));
  const bytes = await readJsonBody(req, undefined, undefined, timing);
  if (bytes instanceof Response) return ctx.auth.finish(bytes);
  const bound = bindJsonBody(bytes, browserKeyOf(req));
  if (!bound) return ctx.auth.finish(apiReply(400, "ValidationFailed"));
  const upstream = await callApi(
    ctx, `/v1/connections/${toolkit}/connect`, "POST", withIdem(req, { "Content-Type": "application/json" }), bound.body,
  );
  if (!upstream) return ctx.auth.finish(apiReply(502, "Internal"));
  if (upstream.status !== 200) return relayResponse(upstream, ctx.auth, RELAY_HEADERS);
  const attempt = upstream.headers.get(CONNECT_ATTEMPT_HEADER);
  const answer = connectConnectionResponseSchema.safeParse(await upstream.json().catch(() => undefined));
  if (attempt === null || !CONNECT_ATTEMPT_PATTERN.test(attempt) || !answer.success) return ctx.auth.finish(apiReply(502, "Internal"));
  return ctx.auth.finish(withCookies(jsonAnswer(200, { authorizeUrl: answer.data.authorizeUrl }, API_HEADERS), [
    connectCookie(BROWSER_COOKIE, bound.key, ctx.secure), connectCookie(ATTEMPT_COOKIE, attempt, ctx.secure),
    expiredConnectCookie(GRANT_COOKIE, ctx.secure),
  ]));
}

export type CallbackOutcome =
  | { readonly connection: "connected" | "pending" }
  | { readonly connection: "confirm"; readonly grant: string }
  | { readonly connection: "error"; readonly reason: string };

const outcomeCookies = (o: CallbackOutcome, secure: boolean): string[] => {
  if (o.connection === "confirm") return [connectCookie(GRANT_COOKIE, o.grant, secure)];
  if (o.connection === "pending" || (o.connection === "error" && ATTEMPT_STANDS.has(o.reason))) return [];
  return dropAll(secure);
};
async function resolveCallback(config: LiveConfig, req: Request, route: "callback" | "callback/status"): Promise<CallbackOutcome> {
  const attempt = attemptOf(req);
  if (attempt === undefined) return { connection: "error", reason: "invalid_attempt" };
  const o = await fetchOAuthOutcome(req, {
    url: `${config.apiUrl}/oauth/connections/${route}`, maxLen: MAX_PARAM_LENGTH,
    queryNames: route === "callback" ? ["connected_account_id", "session_uri"] : [],
    param: "connection", grantHeader: CONNECT_GRANT_HEADER, grantPattern: CONNECT_GRANT_PATTERN,
    invalidReason: "invalid_attempt", allowPending: true, browserKey: browserKeyOf(req),
    extraHeaders: { [CONNECT_ATTEMPT_HEADER]: attempt },
    validReason: (r) => connectErrorReasonSchema.safeParse(r).success, fetch: config.fetch, timeoutMs: config.timeoutMs,
  });
  return o.state === "confirm" ? { connection: o.state, grant: o.grant }
    : o.state === "error" ? { connection: o.state, reason: o.reason } : { connection: o.state };
}
const connLanding = (o: CallbackOutcome, cookies: readonly string[]) => {
  const params = o.connection === "error" ? { connection: o.connection, reason: o.reason } : { connection: o.connection };
  return landing(CONNECTIONS_RETURN_PATH, params, cookies);
};

export async function completeManagedConnect(req: Request, setup: LiveSetup | null): Promise<Response> {
  if (!setup) return apiReply(404, "NotFound", LANDING_HEADERS);
  if (req.method !== "GET") return apiReply(405, "NotFound", { Allow: "GET" });
  if (!setup.ok) { reportSetupProblem(setup.problem); return connLanding({ connection: "error", reason: UNAVAILABLE }, []); }
  const outcome = await resolveCallback(setup.config, req, "callback");
  return connLanding(outcome, outcomeCookies(outcome, isHttps(req, setup.config.trustProxy)));
}

export async function managedConnectStatus(req: Request, setup: LiveSetup | null): Promise<Response> {
  const ctx = await requireLiveSession(req, setup, "GET");
  if (ctx instanceof Response) return ctx;
  const outcome = await resolveCallback(ctx.config, req, "callback/status");
  const payload = outcome.connection === "error" ? outcome : { connection: outcome.connection };
  return ctx.auth.finish(withCookies(jsonAnswer(200, payload, API_HEADERS), outcomeCookies(outcome, ctx.secure)));
}

export async function readPendingConnection(req: Request, setup: LiveSetup | null): Promise<Response> {
  const ctx = await requireLiveSession(req, setup, "GET");
  if (ctx instanceof Response) return ctx;
  const grant = grantOf(req);
  if (grant === undefined) return ctx.auth.finish(apiReply(404, "NotFound"));
  const drop = (u: Response) => (u.status === 404 ? [expiredConnectCookie(GRANT_COOKIE, ctx.secure)] : []);
  return relayApi(ctx, "/v1/connections/pending", "GET", { [CONNECT_GRANT_HEADER]: grant }, undefined, drop);
}

export async function cancelPendingConnection(req: Request, setup: LiveSetup | null): Promise<Response> {
  if (!setup) return apiReply(404, "NotFound");
  const trustProxy = setup.ok ? setup.config.trustProxy : trustProxyFromEnv();
  if (req.method !== "DELETE") return apiReply(405, "NotFound", { Allow: "DELETE" });
  if (!isSameOrigin(req, trustProxy)) return apiReply(403, "Forbidden");
  // Keep cookies intact when live settings are invalid so the owner can retry later (D-2).
  if (!setup.ok) { reportSetupProblem(setup.problem); return apiReply(503, "Internal"); }
  const drop = dropAll(isHttps(req, trustProxy));
  const [attempt, grant] = [attemptOf(req), grantOf(req)];
  if (attempt === undefined && grant === undefined) return emptyNoStore(204, drop);
  const ctx = await requireLiveSession(req, setup, "DELETE");
  if (ctx instanceof Response) return ctx;
  const headers: Record<string, string> = {
    ...(grant !== undefined ? { [CONNECT_GRANT_HEADER]: grant } : {}),
    ...(attempt !== undefined ? { [CONNECT_ATTEMPT_HEADER]: attempt } : {}),
  };
  return relayApi(ctx, "/v1/connections/pending", "DELETE", headers, undefined, (u) => (u.ok || u.status === 404 ? drop : []));
}

export async function confirmManagedConnect(req: Request, setup: LiveSetup | null, timing: BodyTiming = {}): Promise<Response> {
  const ctx = await requireLiveSession(req, setup, "POST");
  if (ctx instanceof Response) return ctx;
  const grant = grantOf(req);
  if (grant === undefined) return ctx.auth.finish(apiReply(404, "NotFound"));
  const bytes = await readJsonBody(req, undefined, undefined, timing);
  if (bytes instanceof Response) return ctx.auth.finish(bytes);
  const headers = withIdem(req, { "Content-Type": "application/json", [CONNECT_GRANT_HEADER]: grant });
  // Keep attempt cookie so reloading the callback still answers "connected" (C-5).
  const drop = (u: Response) => namesGrant(bytes, grant) && (u.ok || [403, 404, 409].includes(u.status))
    ? [expiredConnectCookie(GRANT_COOKIE, ctx.secure)] : [];
  return relayApi(ctx, "/v1/connections/confirm", "POST", headers, bytes, drop);
}
