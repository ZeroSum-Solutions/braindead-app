/**
 * Same-origin proxy from /api/v1/... to apps/api. Ignores caller Authorization headers, injects the
 * session access token from httpOnly cookies, and forwards only allow-listed routes.
 */
import {
  DOCUMENT_INTAKE_APPLY_PATH, INTAKE_APPLY_BODY_LIMIT, MEDIA_CONTENT_TYPES, MEDIA_LIMITS, PENDING_GRANT_HEADER,
} from "@zs/contracts";
import { readBoundedBody, type BodyTiming } from "./body";
import { bindConnectStart, expiredGrantCookie, isConnectStart, namesGrant, pendingGrantOf, readsPendingGrant } from "./calendar-connect";
import {
  BODY_DEADLINE_MS, BODY_REFUSED, JSON_BODY_LIMIT, UPSTREAM_TIMEOUT_MS, apiReply, copyHeaders, fetchUpstream, isJsonRequest,
} from "./http";
import { reportSetupProblem, type LiveSetup } from "./live-config";
import { isSameOrigin } from "./origin";
import { authFor, lookupSession, relayResponse } from "./supabase";

export { isSameOrigin } from "./origin";
export { liveSetupFromEnv } from "./live-config";

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const AREAS = new Set([
  "booking", "crm", "contacts", "enrichment", "intake", "members", "approvals", "sources", "inbox",
  "home", "agents", "sites", "calendar", "transcriptions", "document-intake", "browser", "media", "setup",
]);
const SINGLE = new Set(["me", "members", "approvals", "sources", "sites", "business", "transcriptions", "browser", "setup"]);
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const WITH_BODY = new Set(["POST", "PUT"]);
const REQUEST_HEADERS = ["accept", "content-type", "idempotency-key"];
const RESPONSE_HEADERS = ["content-type", "content-disposition", "x-content-type-options"];
const UPLOAD_TIMEOUT_MS = 120_000;

const isUpload = (m: string, p: readonly string[]) => m === "POST" && p.length === 3 && p[1] === "media" && p[2] === "assets";
const uploadType = (req: Request) => {
  const ct = (req.headers.get("content-type") ?? "").trim().toLowerCase();
  return MEDIA_CONTENT_TYPES.find((t) => t === ct) ?? null;
};
const SPECIAL_ROUTES: Record<string, (m: string, r: readonly string[]) => boolean> = {
  connections: (m, r) => (r.length === 0 ? m === "GET" : m === "POST" && r.length === 2 && r[1] === "disconnect"),
  billing: (m, r) => (m === "GET" && r.join("/") === "plan") || (m === "POST" && ["plan/checkout", "portal"].includes(r.join("/"))),
  wallet: (m, r) => m === "GET" && r.length === 0,
  actions: (m, r) => m === "GET" && r.length <= 1,
  shopify: (m, r) => r[0] === "claims" && (
    (r.length === 1 && m === "POST")
    || (r.length === 2 && ((m === "GET" && r[1] === "current") || (m === "DELETE" && r[1] !== "current")))
    || (r.length === 3 && m === "POST" && r[2] === "confirm")
  ),
};

function routeAllowed(method: string, path: readonly string[]): boolean {
  const [version, area, ...rest] = path;
  if (version !== "v1" || !area || !path.every((s) => SEGMENT.test(s))) return false;
  return SPECIAL_ROUTES[area]?.(method, rest) ?? (rest.length === 0 ? SINGLE.has(area) : AREAS.has(area));
}

export async function proxyApiRequest(
  req: Request, path: readonly string[], setup: LiveSetup | null, timing: BodyTiming = {},
): Promise<Response> {
  if (!setup) return apiReply(503, "Internal");
  if (!setup.ok) { reportSetupProblem(setup.problem); return apiReply(503, "Internal"); }
  const { config } = setup;
  if (!METHODS.has(req.method) || !routeAllowed(req.method, path)) return apiReply(404, "NotFound");
  if (!isSameOrigin(req, config.trustProxy)) return apiReply(403, "Forbidden");
  const auth = authFor(req, config);
  const lookup = await lookupSession(auth);
  if (lookup.status === "unavailable") return auth.finish(apiReply(502, "Internal"));
  if (lookup.status === "signed_out") return auth.finish(apiReply(401, "Unauthorized"));

  const headers = new Headers({ Authorization: `Bearer ${lookup.session.access_token}` });
  copyHeaders(req.headers, headers, REQUEST_HEADERS);
  const grant = readsPendingGrant(req.method, path) ? pendingGrantOf(req) : undefined;
  if (grant !== undefined) headers.set(PENDING_GRANT_HEADER, grant);

  let body: Uint8Array<ArrayBuffer> | undefined;
  const upload = isUpload(req.method, path);
  if (WITH_BODY.has(req.method)) {
    const type = upload ? uploadType(req) : isJsonRequest(req) ? "json" : null;
    if (!type) return auth.finish(apiReply(400, "ValidationFailed"));
    if (upload) headers.set("content-type", type);
    const maxBytes = upload
      ? MEDIA_LIMITS.fileBytes
      : DOCUMENT_INTAKE_APPLY_PATH.test(`/${path.join("/")}`) ? INTAKE_APPLY_BODY_LIMIT : JSON_BODY_LIMIT;
    const read = await readBoundedBody(req, { maxBytes, deadlineMs: upload ? UPLOAD_TIMEOUT_MS : BODY_DEADLINE_MS, ...timing });
    if (!read.ok) return auth.finish(apiReply(BODY_REFUSED[read.reason], "ValidationFailed"));
    body = read.bytes;
  }
  let setCookie: string | null = null;
  if (body && isConnectStart(req.method, path)) {
    const bound = bindConnectStart(req, body, config.trustProxy);
    if (!bound) return auth.finish(apiReply(400, "ValidationFailed"));
    body = bound.body; setCookie = bound.cookie;
  }
  const upstream = await fetchUpstream(
    `${config.apiUrl}/${path.join("/")}${new URL(req.url).search}`,
    { method: req.method, headers, ...(body ? { body } : {}) },
    config.fetch, config.timeoutMs ?? (upload ? UPLOAD_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS),
  );
  if (!upstream) return auth.finish(apiReply(502, "Internal"));
  const cookies: string[] = setCookie && upstream.ok ? [setCookie] : [];
  const confirmsThis = req.method !== "POST" || namesGrant(body, grant ?? "");
  if (grant !== undefined && confirmsThis && ((upstream.ok && req.method === "POST") || [403, 404, 409].includes(upstream.status))) {
    cookies.push(expiredGrantCookie(req, config.trustProxy));
  }
  return relayResponse(upstream, auth, RESPONSE_HEADERS, cookies);
}
