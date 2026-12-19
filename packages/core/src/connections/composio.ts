// Connections C-2, C-3, C-8, C-10: low-level Composio REST client (v3.1).
// Sends only `x-api-key`, builds execute envelopes from 4 fixed fields, follows no redirects,
// reads bounded bodies, drops credentials/state, and never leaks provider text in errors.
import { z } from "zod";
import { OVERRIDE_KEYS } from "./catalog.js";
import { asRecord, readBoundedBody, SECOND, tryParseJson } from "./shared.js";

export const COMPOSIO_BASE_URL = "https://backend.composio.dev/api/v3.1";
export const COMPOSIO_TIMEOUT_MS = 6 * SECOND;
export const COMPOSIO_MAX_BODY_BYTES = 1024 * 1024;
export const COMPOSIO_MAX_ERROR_BODY_BYTES = 16 * 1024; // longer error bodies are dropped whole (`unknown`)

export type ComposioErrorKind = "rate_limited" | "key_refused" | "not_found" | "bad_request" | "unavailable";
export type ComposioErrorClass = "provider_refused" | "transient" | "unknown";
export interface ComposioErrorInfo {
  readonly errorClass: ComposioErrorClass; readonly body?: unknown;
  readonly requestId?: string; readonly namedAccountId?: string;
}
/** `body` is non-enumerable so JSON.stringify/spreads/loggers never emit provider payloads. */
export class ComposioError extends Error {
  readonly errorClass: ComposioErrorClass;
  readonly requestId?: string;
  readonly namedAccountId?: string;
  declare readonly body: unknown;
  constructor(
    readonly kind: ComposioErrorKind, readonly status?: number,
    readonly detail?: "too_large" | "malformed" | "timeout" | "network",
    readonly accountId?: string, info?: ComposioErrorInfo,
  ) {
    super(`composio ${kind}${status === undefined ? "" : ` ${status}`}${detail ? ` ${detail}` : ""}`);
    this.name = "ComposioError";
    const fallback = detail === "timeout" || detail === "network" ? "transient"
      : status !== undefined ? classifyHttpError(status, undefined).errorClass : "unknown";
    this.errorClass = info?.errorClass ?? fallback;
    if (info?.requestId !== undefined) this.requestId = info.requestId;
    if (info?.namedAccountId !== undefined) this.namedAccountId = info.namedAccountId;
    Object.defineProperty(this, "body", { value: info?.body, enumerable: false, writable: false });
  }
}

const REFUSABLE_STATUSES = [400, 404, 422], TRANSIENT_STATUSES = [402, 408, 429];
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ENVELOPE_KEYS = ["message", "status", "request_id", "suggested_fix"];
const ACCOUNT_KEYS = ["connected_account_id", "connectedAccountId", "id"];
const STATUS_FIELDS = ["status_code", "statusCode", "http_status", "httpStatus", "status"] as const;
const safeId = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max && /^[\x21-\x7e]+$/.test(v) ? v : undefined;

/** Strict documented envelope only: root `{error}`, error `{message, status, request_id, suggested_fix?}`. */
function strictEnvelope(body: unknown): { status: number; requestId: string | undefined } | undefined {
  const root = asRecord(body);
  const error = root && Object.keys(root).length === 1 ? asRecord(root["error"]) : undefined;
  if (!error || !Object.keys(error).every((k) => ENVELOPE_KEYS.includes(k))) return undefined;
  const { message, status, request_id: requestId, suggested_fix: fix } = error;
  if (typeof message !== "string" || !message || typeof status !== "number" || !Number.isInteger(status)) return undefined;
  if ((fix !== undefined && typeof fix !== "string") || typeof requestId !== "string") return undefined;
  return { status, requestId: REQUEST_ID_RE.test(requestId) ? requestId : undefined };
}
/** Bounded scan (depth 6, 200 nodes) for any account id field inside an error body. */
function scanForAccountId(body: unknown): string | undefined {
  let budget = 200;
  const walk = (v: unknown, d: number): string | undefined => {
    if (d > 6 || budget-- <= 0) return undefined;
    if (Array.isArray(v)) { for (const x of v) { const id = walk(x, d + 1); if (id) return id; } return undefined; }
    const rec = asRecord(v);
    if (!rec) return undefined;
    for (const k of ACCOUNT_KEYS) { const id = safeId(rec[k], 128); if (id) return id; }
    for (const x of Object.values(rec)) { const id = walk(x, d + 1); if (id) return id; }
    return undefined;
  };
  return walk(body, 0);
}
/** Classifies non-2xx responses from status + strict envelope only (never message text). */
export function classifyHttpError(status: number, body: unknown): ComposioErrorInfo {
  const env = strictEnvelope(body);
  const requestId = env?.status === status ? env.requestId : undefined;
  const namedAccountId = scanForAccountId(body);
  const base = {
    ...(body === undefined ? {} : { body }), ...(requestId ? { requestId } : {}), ...(namedAccountId ? { namedAccountId } : {}),
  };
  if (status >= 500 || TRANSIENT_STATUSES.includes(status)) return { errorClass: "transient", ...base };
  const refused = REFUSABLE_STATUSES.includes(status) && env?.status === status
    && requestId !== undefined && namedAccountId === undefined;
  return { errorClass: refused ? "provider_refused" : "unknown", ...base };
}

/** C-8: unknown statuses fail closed as `UNKNOWN`. */
export const COMPOSIO_STATUSES = Object.freeze([
  "INITIATED", "INITIALIZING", "ACTIVE", "INACTIVE", "FAILED", "EXPIRED", "REVOKED",
] as const);
export type ComposioStatus = (typeof COMPOSIO_STATUSES)[number] | "UNKNOWN";
export const normalizeStatus = (raw: unknown): ComposioStatus => {
  const upper = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  return (COMPOSIO_STATUSES as readonly string[]).includes(upper) ? (upper as ComposioStatus) : "UNKNOWN";
};
export const completeDecision = (s: ComposioStatus): "go" | "pending" | "refuse" =>
  s === "ACTIVE" ? "go" : s === "INITIATED" || s === "INITIALIZING" ? "pending" : "refuse";
export const liveDecision = (s: ComposioStatus): "active" | "reauthorize" => (s === "ACTIVE" ? "active" : "reauthorize");

export interface ComposioAccount {
  readonly id: string; readonly status: ComposioStatus; readonly userId: string | null;
  readonly toolkit: string | null; readonly authConfigId: string | null;
}
export interface ComposioLink { readonly redirectUrl: string; readonly connectedAccountId: string; readonly expiresAt: string | null }
export interface ExecuteInput {
  readonly slug: string; readonly version: string; readonly userId: string;
  readonly connectedAccountId: string; readonly arguments: Readonly<Record<string, unknown>>;
}
export type ExecuteEnvelope = {
  readonly connected_account_id: string; readonly user_id: string;
  readonly version: string; readonly arguments: Readonly<Record<string, unknown>>;
};
export type ExecuteFailure = "auth" | "forbidden" | "rate_limited" | "unavailable";
export type ExecuteOutcome = { readonly kind: "ok"; readonly data: unknown } | { readonly kind: "failed"; readonly reason: ExecuteFailure };
export interface ProxyRequest { readonly method: "GET" | "POST" | "DELETE"; readonly endpoint: string; readonly body?: unknown }
export interface ProxyAnswer { readonly status: number; readonly data: unknown }
export interface ComposioTool {
  readonly slug: string; readonly toolkit: string | null; readonly version: string | null;
  readonly versions: readonly string[]; readonly deprecated: boolean;
}
export interface ComposioClient {
  link(input: { authConfigId: string; userId: string; callbackUrl: string }, signal?: AbortSignal): Promise<ComposioLink>;
  completeAuth(input: { sessionUri: string; userId: string }, signal?: AbortSignal):
    Promise<{ connectedAccountId: string; toolkit: string | null }>;
  getAccount(id: string, signal?: AbortSignal): Promise<ComposioAccount | null>;
  proxy(input: { connectedAccountId: string; userId: string; request: ProxyRequest }, signal?: AbortSignal): Promise<ProxyAnswer>;
  deleteAccount(id: string, signal?: AbortSignal): Promise<void>;
  execute(input: ExecuteInput, signal?: AbortSignal): Promise<ExecuteOutcome>;
  getTool(slug: string, signal?: AbortSignal, version?: string): Promise<ComposioTool | null>;
}
export interface ComposioClientConfig {
  readonly apiKey: string; readonly baseUrl?: string; readonly fetch?: typeof fetch;
  readonly timeoutMs?: number; readonly maxBodyBytes?: number; readonly maxErrorBodyBytes?: number;
}

const accountSchema = z.object({
  id: z.string().min(1).max(128), status: z.unknown().optional(), user_id: z.string().max(256).nullish(),
  toolkit: z.object({ slug: z.string().max(100).nullish() }).nullish(),
  auth_config: z.object({ id: z.string().max(128).nullish() }).nullish(),
});
const linkSchema = z.object({
  redirect_url: z.url({ protocol: /^https$/ }).max(2048),
  connected_account_id: z.string().min(1).max(128), expires_at: z.string().max(64).nullish(),
});
const completeSchema = z.object({ connected_account_id: z.string().min(1).max(128), toolkit_slug: z.string().max(100).nullish() });
const executeSchema = z.object({ successful: z.boolean(), data: z.unknown().optional(), error: z.unknown().optional() });
const proxySchema = z.object({ status: z.number().int().min(100).max(599), data: z.unknown().optional() });
const toolSchema = z.object({
  slug: z.string().min(1).max(200), toolkit: z.object({ slug: z.string().max(200).nullish() }).nullish(),
  version: z.string().max(100).nullish(), available_versions: z.array(z.string().max(100)).max(1000).nullish(), is_deprecated: z.boolean(),
});

/** C-3: builds execute body from pinned fields only and rejects override keys. */
export function buildExecuteEnvelope(input: ExecuteInput): ExecuteEnvelope {
  if (!input.version) throw new Error("A tool call needs a pinned version");
  if (Object.keys(input.arguments).some((k) => OVERRIDE_KEYS.has(k))) throw new Error("Arguments may not carry an override field");
  return { connected_account_id: input.connectedAccountId, user_id: input.userId, version: input.version, arguments: input.arguments };
}
/** C-10, C-14: classifies `successful: false` from numeric status fields only (401 outranks 403). */
export function classifyExecuteFailure(envelope: { readonly error?: unknown; readonly data?: unknown }): ExecuteFailure {
  const s: number[] = [];
  for (const part of [envelope.error, envelope.data]) {
    const rec = asRecord(part);
    if (!rec) continue;
    for (const f of STATUS_FIELDS) if (typeof rec[f] === "number" && Number.isInteger(rec[f])) s.push(rec[f]);
  }
  return s.includes(429) ? "rate_limited" : s.includes(401) ? "auth" : s.includes(403) ? "forbidden" : "unavailable";
}
// A-5: 401/403/410 on Composio's own HTTP status mean our key/project was refused, never the store grant.
const kindOf = (status: number): ComposioErrorKind =>
  status === 429 || status === 402 ? "rate_limited" : status === 401 || status === 403 || status === 410 ? "key_refused"
    : status === 404 ? "not_found" : status >= 400 && status < 500 ? "bad_request" : "unavailable";
const trimSlashes = (url: string): string => {
  let e = url.length;
  while (e > 0 && url.charCodeAt(e - 1) === 47) e--;
  return url.slice(0, e);
};

export function createComposioClient(config: ComposioClientConfig): ComposioClient {
  const base = trimSlashes(config.baseUrl ?? COMPOSIO_BASE_URL);
  const doFetch = config.fetch ?? fetch, timeoutMs = config.timeoutMs ?? COMPOSIO_TIMEOUT_MS;
  const maxBody = config.maxBodyBytes ?? COMPOSIO_MAX_BODY_BYTES, maxErr = config.maxErrorBodyBytes ?? COMPOSIO_MAX_ERROR_BODY_BYTES;
  const enc = encodeURIComponent;

  async function call(
    method: string, path: string, body: unknown, signal: AbortSignal | undefined,
  ): Promise<{ status: number; json: unknown }> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      const hasBody = body !== undefined;
      res = await doFetch(`${base}${path}`, {
        method, redirect: "error",
        headers: { "x-api-key": config.apiKey, accept: "application/json", ...(hasBody ? { "content-type": "application/json" } : {}) },
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      const isTimeout = timeout.aborted || (e instanceof Error && e.name === "TimeoutError");
      throw new ComposioError("unavailable", undefined, isTimeout ? "timeout" : "network");
    }
    try {
      if (!res.ok) {
        let errBody: unknown;
        try {
          const read = await readBoundedBody(res, maxErr);
          const parsed = read.ok && read.text ? tryParseJson(read.text) : null;
          errBody = parsed?.ok ? parsed.value : undefined;
        } catch {
          const detail = timeout.aborted ? "timeout" : "network";
          throw new ComposioError(kindOf(res.status), res.status, detail, undefined, { errorClass: "transient" });
        }
        throw new ComposioError(kindOf(res.status), res.status, undefined, undefined, classifyHttpError(res.status, errBody));
      }
      const read = await readBoundedBody(res, maxBody);
      if (!read.ok) throw new ComposioError("unavailable", res.status, "too_large");
      if (!read.text) return { status: res.status, json: undefined };
      const parsed = tryParseJson(read.text);
      if (!parsed.ok) throw new ComposioError("unavailable", res.status, "malformed");
      return { status: res.status, json: parsed.value };
    } catch (e) {
      if (e instanceof ComposioError) throw e;
      throw new ComposioError("unavailable", res.status, timeout.aborted ? "timeout" : "network");
    }
  }
  const parse = <T>(schema: z.ZodType<T>, json: unknown): T => {
    const p = schema.safeParse(json);
    if (!p.success) throw new ComposioError("unavailable", undefined, "malformed");
    return p.data;
  };
  const on404 = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
    try { return await work; } catch (e) { if (e instanceof ComposioError && e.kind === "not_found") return fallback; throw e; }
  };

  return {
    async link(input, signal) {
      const { json } = await call("POST", "/connected_accounts/link",
        { auth_config_id: input.authConfigId, user_id: input.userId, callback_url: input.callbackUrl }, signal);
      const p = linkSchema.safeParse(json);
      if (!p.success) {
        // B-7: surface the created account ID on malformed responses so callers can clean it up.
        const named = asRecord(json)?.["connected_account_id"];
        const accountId = typeof named === "string" && named.length > 0 && named.length <= 128 ? named : undefined;
        throw new ComposioError("unavailable", undefined, "malformed", accountId);
      }
      return { redirectUrl: p.data.redirect_url, connectedAccountId: p.data.connected_account_id, expiresAt: p.data.expires_at ?? null };
    },
    completeAuth: async (input, signal) => {
      const out = parse(completeSchema, (await call("POST", "/connected_accounts/complete_auth",
        { session_uri: input.sessionUri, user_id: input.userId }, signal)).json);
      return { connectedAccountId: out.connected_account_id, toolkit: out.toolkit_slug ?? null };
    },
    getAccount: (id, signal) => on404((async () => {
      const out = parse(accountSchema, (await call("GET", `/connected_accounts/${enc(id)}`, undefined, signal)).json);
      return {
        id: out.id, status: normalizeStatus(out.status), userId: out.user_id ?? null,
        toolkit: out.toolkit?.slug?.toLowerCase() ?? null, authConfigId: out.auth_config?.id ?? null,
      };
    })(), null),
    async proxy(input, signal) {
      const { endpoint, method, body } = input.request;
      if (!/^\/[A-Za-z0-9._/-]*$/.test(endpoint) || endpoint.startsWith("//") || endpoint.includes(".."))
        throw new Error("A proxy request needs a path relative to the base URL");
      const payload = {
        connected_account_id: input.connectedAccountId, user_id: input.userId,
        endpoint, method, ...(body === undefined ? {} : { body }),
      };
      const out = parse(proxySchema, (await call("POST", "/tools/execute/proxy", payload, signal)).json);
      return { status: out.status, data: out.data };
    },
    deleteAccount: (id, signal) =>
      on404(call("DELETE", `/connected_accounts/${enc(id)}`, undefined, signal).then(() => undefined), undefined),
    getTool: (slug, signal, version) => on404((async () => {
      const query = version === undefined ? "" : `?toolkit_versions=${enc(version)}`;
      const out = parse(toolSchema, (await call("GET", `/tools/${enc(slug)}${query}`, undefined, signal)).json);
      return {
        slug: out.slug, toolkit: out.toolkit?.slug?.toLowerCase() ?? null, version: out.version ?? null,
        versions: [...new Set([...(out.available_versions ?? []), ...(out.version ? [out.version] : [])])], deprecated: out.is_deprecated,
      };
    })(), null),
    async execute(input, signal) {
      const out = parse(executeSchema, (await call("POST", `/tools/execute/${enc(input.slug)}`, buildExecuteEnvelope(input), signal)).json);
      if (!out.successful) return { kind: "failed", reason: classifyExecuteFailure(out) };
      return out.data == null ? { kind: "failed", reason: "unavailable" } : { kind: "ok", data: out.data };
    },
  };
}
