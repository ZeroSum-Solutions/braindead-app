// Google OAuth 2.0 and Calendar API v3 client over injected fetch (google-calendar.md G-1..G-10).
import { z } from "zod";
import { asRecord, parseOrThrow, readJson, secureUrlField, TOO_LARGE, type Fetch } from "../delivery/http.js";
import {
  GoogleRequestFailed, type GoogleClient, type GoogleEvent, type GoogleEventPage,
  type GoogleEventTime, type GoogleTokenGrant, type RequestOptions,
} from "./types.js";

export const GOOGLE_DEFAULT_OAUTH_BASE_URL = "https://accounts.google.com";
export const GOOGLE_DEFAULT_TOKEN_BASE_URL = "https://oauth2.googleapis.com";
export const GOOGLE_DEFAULT_API_BASE_URL = "https://www.googleapis.com";
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar.events"] as const;
export const GOOGLE_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const GOOGLE_EVENTS_PAGE_SIZE = 250;

export const googleClientConfigSchema = z.strictObject({
  clientId: z.string().min(1).max(512),
  clientSecret: z.string().min(1).max(512),
  redirectUrl: secureUrlField("redirectUrl").optional(),
  scopes: z.array(z.string().min(1).max(200).regex(/^[^\s]+$/)).min(1).max(10).optional(),
  oauthBaseUrl: secureUrlField("oauthBaseUrl").default(GOOGLE_DEFAULT_OAUTH_BASE_URL),
  tokenBaseUrl: secureUrlField("tokenBaseUrl").default(GOOGLE_DEFAULT_TOKEN_BASE_URL),
  apiBaseUrl: secureUrlField("apiBaseUrl").default(GOOGLE_DEFAULT_API_BASE_URL),
});
export type GoogleClientConfig = z.input<typeof googleClientConfigSchema>;
export type ParsedGoogleClientConfig = z.infer<typeof googleClientConfigSchema>;
export interface ConfiguredGoogleClient extends GoogleClient { readonly config: ParsedGoogleClientConfig }

const str = (v: unknown): v is string => typeof v === "string";
const word = (v: unknown): string | null => (str(v) && /^[A-Za-z_]{1,60}$/.test(v) ? v.toLowerCase() : null);
const unreadable = (s: number) => new GoogleRequestFailed("google_unreadable_response", true, s);
const tooLarge = (s: number) => new GoogleRequestFailed("google_response_too_large", false, s);
const isOk = (s: number) => s >= 200 && s < 300;
const oauthFailure = (s: number, body: unknown) => {
  const name = word(asRecord(body)?.error);
  return (s === 400 || s === 401) && name
    ? new GoogleRequestFailed(name, false, s)
    : new GoogleRequestFailed(`google_${s}${name ? `_${name}` : ""}`, s === 429 || s >= 500, s);
};
const apiFailure = (s: number, body: unknown) => {
  const err = asRecord(asRecord(body)?.error);
  const first = Array.isArray(err?.errors) ? asRecord(err.errors[0]) : null;
  const reason = word(first?.reason) ?? word(err?.status);
  const rl = s === 403 && (reason === "ratelimitexceeded" || reason === "userratelimitexceeded");
  return new GoogleRequestFailed(`google_${s}${reason ? `_${reason}` : ""}`, s === 429 || s >= 500 || rl, s);
};
const assertOk = (s: number, body: unknown, fail: (s: number, b: unknown) => GoogleRequestFailed) => {
  if (body === TOO_LARGE) throw tooLarge(s);
  if (!isOk(s)) throw fail(s, body);
};
const parseOrUnreadable = <T extends z.ZodType>(schema: T, body: unknown, status: number): z.infer<T> => {
  const r = schema.safeParse(body);
  if (!r.success) throw unreadable(status);
  return r.data;
};

function idTokenEmail(idToken: unknown, clientId: string): string | null {
  if (!str(idToken) || idToken.length > 8192) return null;
  const parts = idToken.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return null;
  let claims: Record<string, unknown> | null;
  try { claims = asRecord(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"))); } catch { return null; }
  if (!claims || claims.email_verified === false || claims.email_verified === "false") return null;
  const aud = claims.aud;
  if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) return null;
  return str(claims.email) && claims.email.length >= 3 && claims.email.length <= 254 && claims.email.includes("@") ? claims.email : null;
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096), expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).max(2000).optional(), scope: z.string().max(2000).optional(), id_token: z.unknown().optional(),
});
const pageSchema = z.object({
  items: z.array(z.unknown()).max(2500).default([]),
  nextPageToken: z.string().min(1).max(4096).optional(), nextSyncToken: z.string().min(1).max(4096).optional(),
});
const watchSchema = z.object({
  resourceId: z.string().min(1).max(255),
  expiration: z.union([z.string().regex(/^\d{1,16}$/), z.number().int().nonnegative()]),
});

const pickStr = <K extends string>(o: Record<string, unknown>, ks: readonly K[]): Partial<Record<K, string>> => {
  const out: Partial<Record<K, string>> = {};
  for (const k of ks) if (str(o[k])) out[k] = o[k];
  return out;
};
const eventTime = (v: unknown): GoogleEventTime | undefined => {
  const t = asRecord(v);
  return t ? pickStr(t, ["dateTime", "date", "timeZone"]) : undefined;
};
function pickEvent(value: unknown): GoogleEvent | null {
  const item = asRecord(value);
  if (!item || !str(item.id) || !item.id.length || item.id.length > 1024) return null;
  const [start, end] = [eventTime(item.start), eventTime(item.end)];
  const attendees = Array.isArray(item.attendees) ? item.attendees.flatMap((e) => {
    const a = asRecord(e);
    return a ? [{ ...(typeof a.self === "boolean" ? { self: a.self } : {}), ...pickStr(a, ["responseStatus"]) }] : [];
  }) : undefined;
  const priv = asRecord(asRecord(item.extendedProperties)?.private);
  return {
    id: item.id, ...pickStr(item, ["status", "transparency", "eventType"]),
    ...(start ? { start } : {}), ...(end ? { end } : {}), ...(attendees ? { attendees } : {}),
    ...(priv ? {
      extendedProperties: { private: Object.fromEntries(Object.entries(priv).filter((e): e is [string, string] => str(e[1]))) },
    } : {}),
  };
}

export function createGoogleClient(deps: { readonly config: GoogleClientConfig; readonly fetch?: Fetch }): ConfiguredGoogleClient {
  const config = parseOrThrow(googleClientConfigSchema, deps.config, "Invalid Google config");
  const doFetch: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const trim = (u: string) => u.replace(/\/+$/, "");
  const [oauthBase, tokenBase, apiBase] = [trim(config.oauthBaseUrl), trim(config.tokenBaseUrl), trim(config.apiBaseUrl)];
  const eventsUrl = (calId: string) => `${apiBase}/calendar/v3/calendars/${encodeURIComponent(calId)}/events`;
  const needRedirect = () => {
    if (config.redirectUrl === undefined) throw new Error("Google redirectUrl is not configured");
    return config.redirectUrl;
  };
  async function send(url: string, init: RequestInit, limit: number, opts?: RequestOptions) {
    try {
      const res = await doFetch(url, { ...init, redirect: "manual", ...(opts?.signal ? { signal: opts.signal } : {}) });
      return { status: res.status, body: await readJson(res, limit) };
    } catch { throw new GoogleRequestFailed("google_network", true); }
  }
  const postForm = (url: string, fields: Readonly<Record<string, string>>, opts?: RequestOptions) => send(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  }, 64 * 1024, opts);
  const api = (method: "GET" | "POST", url: string, accessToken: string, json?: unknown, opts?: RequestOptions) => send(url, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`, Accept: "application/json",
      ...(json === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  }, 4 * 1024 * 1024, opts);
  const token = async (fields: Readonly<Record<string, string>>, opts?: RequestOptions) => {
    const r = await postForm(`${tokenBase}/token`, { ...fields, client_id: config.clientId, client_secret: config.clientSecret }, opts);
    assertOk(r.status, r.body, oauthFailure);
    return parseOrUnreadable(tokenSchema, r.body, r.status);
  };

  return {
    config,
    authorizeUrl({ state, codeChallenge, loginHint, hostedDomain }) {
      const q = new URLSearchParams({
        client_id: config.clientId, redirect_uri: needRedirect(), response_type: "code",
        scope: (config.scopes ?? GOOGLE_SCOPES).join(" "), access_type: "offline", prompt: "consent",
        ...(config.scopes === undefined ? { include_granted_scopes: "true" } : {}),
        ...(loginHint === undefined ? {} : { login_hint: loginHint }),
        ...(hostedDomain === undefined ? {} : { hd: hostedDomain }),
        state, code_challenge: codeChallenge, code_challenge_method: "S256",
      });
      return `${oauthBase}/o/oauth2/v2/auth?${q.toString()}`;
    },
    async exchangeCode({ code, codeVerifier }, opts): Promise<GoogleTokenGrant> {
      const g = await token({ code, redirect_uri: needRedirect(), grant_type: "authorization_code", code_verifier: codeVerifier }, opts);
      return {
        accessToken: g.access_token, expiresInSeconds: g.expires_in, refreshToken: g.refresh_token ?? null,
        scope: g.scope ?? "", email: idTokenEmail(g.id_token, config.clientId),
      };
    },
    async refreshAccessToken(refreshToken, opts) {
      const g = await token({ refresh_token: refreshToken, grant_type: "refresh_token" }, opts);
      return { accessToken: g.access_token, expiresInSeconds: g.expires_in };
    },
    async revoke(tok, opts) {
      const r = await postForm(`${tokenBase}/revoke`, { token: tok }, opts);
      if (isOk(r.status) || (r.status === 400 && r.body !== TOO_LARGE && word(asRecord(r.body)?.error) === "invalid_token")) return;
      assertOk(r.status, r.body, oauthFailure);
    },
    async listEvents(accessToken, query, opts): Promise<GoogleEventPage> {
      const p = new URLSearchParams({ singleEvents: "true", maxResults: String(GOOGLE_EVENTS_PAGE_SIZE), showDeleted: "true" });
      const inc = "syncToken" in query;
      if (inc) p.set("syncToken", query.syncToken);
      else { p.set("timeMin", query.timeMin); p.set("timeMax", query.timeMax); }
      if (query.pageToken !== undefined) p.set("pageToken", query.pageToken);
      const r = await api("GET", `${eventsUrl(query.calendarId)}?${p.toString()}`, accessToken, undefined, opts);
      if (r.body !== TOO_LARGE && r.status === 410 && inc) throw new GoogleRequestFailed("sync_token_expired", false, 410);
      assertOk(r.status, r.body, apiFailure);
      const page = parseOrUnreadable(pageSchema, r.body, r.status);
      return {
        items: page.items.map(pickEvent).filter((e): e is GoogleEvent => e !== null),
        nextPageToken: page.nextPageToken ?? null,
        nextSyncToken: page.nextPageToken === undefined ? page.nextSyncToken ?? null : null,
      };
    },
    async insertEvent(accessToken, calId, ev, opts) {
      const r = await api("POST", eventsUrl(calId), accessToken, {
        id: ev.id, summary: ev.summary, start: { dateTime: ev.start }, end: { dateTime: ev.end },
        transparency: "opaque", extendedProperties: { private: { ...ev.privateProperties } },
      }, opts);
      if (isOk(r.status)) return "created";
      if (r.status === 409) return "exists";
      assertOk(r.status, r.body, apiFailure);
      throw unreadable(r.status);
    },
    async watch(accessToken, input, opts) {
      const r = await api("POST", `${eventsUrl(input.calendarId)}/watch`, accessToken, {
        id: input.channelId, type: "web_hook", address: input.address, token: input.token,
      }, opts);
      assertOk(r.status, r.body, apiFailure);
      const ch = parseOrUnreadable(watchSchema, r.body, r.status);
      const expiresAt = Number(ch.expiration);
      if (!Number.isSafeInteger(expiresAt)) throw unreadable(r.status);
      return { resourceId: ch.resourceId, expiresAt };
    },
    async stopChannel(accessToken, input, opts) {
      const r = await api("POST", `${apiBase}/calendar/v3/channels/stop`, accessToken, {
        id: input.channelId, resourceId: input.resourceId,
      }, opts);
      if (!isOk(r.status) && r.status !== 404) assertOk(r.status, r.body, apiFailure);
    },
  };
}
