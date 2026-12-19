import { createHash, randomBytes } from "node:crypto";
import { parseCookieHeader, serializeCookieHeader } from "@supabase/ssr";
import { CONNECT_BROWSER_KEY_HEADER, type ApiErrorCode } from "@zs/contracts";
import { demoErrorBody } from "../api/errors";
import { readBoundedBody, type BodyTiming } from "./body";
import { jsonAnswer } from "./live-config";

export const NO_STORE = { "Cache-Control": "no-store" } as const;
export const API_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } as const;
export const LANDING_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } as const;
export const BODY_REFUSED = { too_large: 413, timeout: 408, failed: 400 } as const;
export const JSON_BODY_LIMIT = 64 * 1024; export const BODY_DEADLINE_MS = 15_000; export const UPSTREAM_TIMEOUT_MS = 15_000;
export const EMPTY_STATUSES = new Set([204, 205, 304]); export const BROWSER_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const apiReply = (status: number, code: ApiErrorCode, extra: Record<string, string> = {}): Response =>
  jsonAnswer(status, demoErrorBody(code), { ...API_HEADERS, ...extra });
export const isRoute = (path: readonly string[], route: readonly string[]): boolean =>
  path.length === route.length && path.every((s, i) => s === route[i]);
export const isJsonRequest = (req: Request): boolean =>
  (req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json");
/** First cookie matching `name` and `pattern`, so a stray duplicate cannot shadow it. */
export const cookieOf = (req: Request, name: string, pattern: RegExp): string | undefined =>
  parseCookieHeader(req.headers.get("cookie") ?? "")
    .find((c) => c.name === name && c.value !== undefined && pattern.test(c.value))?.value;
export const cookieHeader = (
  name: string, value: string, path: string, sameSite: "lax" | "strict", secure: boolean, maxAge: number,
): string => serializeCookieHeader(name, value, { path, httpOnly: true, sameSite, secure, maxAge });
export const newBrowserKey = (): string => randomBytes(32).toString("base64url");
export const bindingOf = (key: string): string => createHash("sha256").update(key, "ascii").digest("base64url");

export function parseJsonObject(bytes: Uint8Array | undefined): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}
/** Injects `browserBinding` derived from the browser key (replacing any client-supplied value). */
export function bindJsonBody(bytes: Uint8Array, existingKey?: string): { body: Uint8Array<ArrayBuffer>; key: string } | null {
  const obj = parseJsonObject(bytes);
  if (!obj) return null;
  const key = existingKey ?? newBrowserKey();
  return { body: new TextEncoder().encode(JSON.stringify({ ...obj, browserBinding: bindingOf(key) })) as Uint8Array<ArrayBuffer>, key };
}
export const namesGrant = (bytes: Uint8Array | undefined, grant: string): boolean =>
  parseJsonObject(bytes)?.grantId === createHash("sha256").update(grant, "utf8").digest("base64url");

export const withCookies = (res: Response, cookies: readonly string[]): Response => {
  for (const cookie of cookies) res.headers.append("Set-Cookie", cookie);
  return res;
};
export const emptyNoStore = (status: number, cookies: readonly string[] = []): Response =>
  withCookies(new Response(null, { status, headers: NO_STORE }), cookies);
export const redirect303 = (loc: string, headers: Record<string, string> = LANDING_HEADERS, cookies: readonly string[] = []): Response =>
  withCookies(new Response(null, { status: 303, headers: { Location: loc, ...headers } }), cookies);
export const landing = (path: string, params: Record<string, string>, cookies: readonly string[] = []): Response =>
  redirect303(`${path}?${new URLSearchParams(params)}`, LANDING_HEADERS, cookies);
export function copyHeaders(from: Headers, to: Headers, names: readonly string[]): void {
  for (const name of names) { const value = from.get(name); if (value) to.set(name, value); }
}
export async function readJsonBody(
  req: Request, maxBytes = JSON_BODY_LIMIT, deadlineMs = BODY_DEADLINE_MS, timing: BodyTiming = {},
): Promise<Uint8Array<ArrayBuffer> | Response> {
  if (!isJsonRequest(req)) return apiReply(400, "ValidationFailed");
  const read = await readBoundedBody(req, { maxBytes, deadlineMs, ...timing });
  return read.ok ? read.bytes : apiReply(BODY_REFUSED[read.reason], "ValidationFailed");
}
export async function fetchUpstream(
  url: string, init: RequestInit, fetchImpl: typeof fetch | undefined, timeoutMs = UPSTREAM_TIMEOUT_MS, signal?: AbortSignal,
): Promise<Response | null> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await (fetchImpl ?? fetch)(url, { ...init, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch { return null; }
}
export function boundedQuery(req: Request, names: readonly string[], maxLen: number): URLSearchParams {
  const given = new URL(req.url).searchParams;
  const query = new URLSearchParams();
  for (const name of names) { const v = given.get(name); if (v !== null) query.set(name, v.slice(0, maxLen)); }
  return query;
}
export type OAuthOutcome =
  | { readonly state: "connected" | "pending" }
  | { readonly state: "confirm"; readonly grant: string }
  | { readonly state: "error"; readonly reason: string };
interface OAuthSpec {
  url: string; queryNames: readonly string[]; maxLen: number; param: string;
  grantHeader: string; grantPattern: RegExp; invalidReason: string;
  allowPending?: boolean; browserKey?: string | undefined; extraHeaders?: Record<string, string>;
  validReason: (reason: string) => boolean; fetch?: typeof fetch | undefined; timeoutMs?: number | undefined;
}
/** Calls an upstream OAuth callback/status endpoint and validates redirect state, grant, and reason strictly. */
export async function fetchOAuthOutcome(req: Request, spec: OAuthSpec): Promise<OAuthOutcome> {
  const query = spec.queryNames.length ? boundedQuery(req, spec.queryNames, spec.maxLen) : new URLSearchParams();
  const headers = new Headers({ Accept: "application/json", ...spec.extraHeaders });
  if (spec.browserKey !== undefined) headers.set(CONNECT_BROWSER_KEY_HEADER, spec.browserKey);
  const up = await fetchUpstream(`${spec.url}?${query}`, { headers }, spec.fetch, spec.timeoutMs);
  if (!up) return { state: "error", reason: "unavailable" };
  if (up.status === 400) return { state: "error", reason: spec.invalidReason };
  const loc = up.status === 303 ? URL.parse(up.headers.get("location") ?? "") : null;
  const state = loc?.searchParams.get(spec.param);
  if (state === "connected" || (spec.allowPending && state === "pending")) return { state };
  const grant = up.headers.get(spec.grantHeader);
  if (state === "confirm" && grant !== null && spec.grantPattern.test(grant)) return { state, grant };
  const reason = loc?.searchParams.get("reason");
  return state === "error" && reason && spec.validReason(reason) ? { state, reason } : { state: "error", reason: "unavailable" };
}
