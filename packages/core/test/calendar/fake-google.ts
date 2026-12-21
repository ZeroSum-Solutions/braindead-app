// In-process stand-in for Google OAuth, token/revoke, and Calendar v3 (list/insert/watch/stop) on 127.0.0.1.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { GoogleClientConfig } from "../../src/index.js";

export type FakeGoogleEndpoint = "authorize" | "token" | "revoke" | "list" | "insert" | "watch" | "stop";
export type FakeGoogleBehaviour =
  | { readonly status: number; readonly body?: unknown; readonly reason?: string; readonly headers?: Readonly<Record<string, string>> }
  | "drop" | { readonly huge: number; readonly status?: number }
  | { readonly hold: Promise<void>; readonly then?: FakeGoogleBehaviour; readonly reached?: () => void };
export interface FakeGoogleRequest {
  readonly endpoint: FakeGoogleEndpoint | null; readonly method: string; readonly path: string;
  readonly query: Readonly<Record<string, string>>; readonly headers: IncomingHttpHeaders; readonly raw: string;
  readonly form: Readonly<Record<string, string>>; readonly json: unknown;
  readonly bearer: string | null; readonly grantId: string | null; readonly at: number;
}
export interface FakeGrant {
  readonly id: string; readonly refreshToken: string | null; readonly email: string | null;
  readonly scope: string; readonly revoked: boolean; readonly accessTokens: readonly string[];
}
export interface FakeEventInput {
  readonly id: string; readonly status?: string; readonly summary?: string;
  readonly transparency?: string; readonly eventType?: string;
  readonly start?: { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string };
  readonly end?: { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string };
  readonly attendees?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly extendedProperties?: { readonly private?: Readonly<Record<string, string>>; readonly shared?: Readonly<Record<string, string>> };
  readonly recurrence?: { readonly everyMs: number; readonly count: number };
  readonly [extra: string]: unknown;
}
export type FakeEvent = FakeEventInput & { readonly status: string; readonly updated: string };
export interface FakeCalendar {
  readonly id: string; put(event: FakeEventInput): FakeEvent; remove(eventId: string): void;
  get(eventId: string): FakeEvent | undefined; events(): FakeEvent[]; readonly position: number;
}
export interface FakeChannel {
  readonly id: string; readonly resourceId: string; readonly calendarId: string; readonly address: string;
  readonly token: string | null; readonly expiration: number; readonly stopped: boolean; readonly messages: number;
}
type CodeIn = {
  readonly codeChallenge: string; readonly redirectUri?: string; readonly code?: string; readonly email?: string | null;
  readonly emailVerified?: boolean; readonly scope?: string; readonly refreshToken?: boolean; readonly idToken?: boolean;
};
type Consent = { readonly deny?: boolean; readonly email?: string | null; readonly scope?: string; readonly refreshToken?: boolean };
export interface FakeGoogle {
  readonly baseUrl: string; readonly clientId: string; readonly clientSecret: string;
  clientConfig(over?: Partial<GoogleClientConfig>): GoogleClientConfig; registerCode(input: CodeIn): string;
  setConsent(consent: Consent): void; revokeGrant(token: string): void; expireAccessTokens(): void; grants(): FakeGrant[];
  issueGrant(input?: { readonly email?: string | null; readonly scope?: string }):
    { grantId: string; refreshToken: string; accessToken: string };
  calendar(calendarId: string): FakeCalendar; expireSyncTokens(calendarId?: string): void; setPageSize(size: number): void;
  failNext(endpoint: FakeGoogleEndpoint, ...behaviours: FakeGoogleBehaviour[]): void;
  readonly requests: readonly FakeGoogleRequest[]; requestsTo(endpoint: FakeGoogleEndpoint): FakeGoogleRequest[];
  channels(): FakeChannel[]; channel(channelId: string): FakeChannel | undefined;
  notify(channelId: string, state?: "sync" | "exists" | "not_exists"): Promise<number>;
  notifyCalendar(calendarId: string): Promise<number[]>; close(): Promise<void>;
}

const DEF_SCOPE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email openid";
const EVENT_ID = /^[a-v0-9]{5,1024}$/, hex = (n: number) => randomBytes(n).toString("hex");
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const ERR: Record<number, [string, string, string]> = {
  400: ["INVALID_ARGUMENT", "invalid", "invalid_request"], 401: ["UNAUTHENTICATED", "authError", "invalid_client"],
  403: ["PERMISSION_DENIED", "forbidden", "server_error"], 404: ["NOT_FOUND", "notFound", "server_error"],
  409: ["ALREADY_EXISTS", "duplicate", "server_error"], 410: ["GONE", "fullSyncRequired", "server_error"],
  429: ["RESOURCE_EXHAUSTED", "rateLimitExceeded", "rate_limit_exceeded"],
  500: ["INTERNAL", "backendError", "internal_failure"], 502: ["UNAVAILABLE", "backendError", "server_error"],
  503: ["UNAVAILABLE", "backendError", "temporarily_unavailable"],
};
export const googleApiError = (status: number, reason: string, message = "Scripted failure."): unknown => ({
  error: { code: status, message, errors: [{ domain: "global", reason, message }], status: ERR[status]?.[0] ?? "UNKNOWN" },
});
export const googleOAuthError = (error: string, description = "Scripted failure.") => ({ error, error_description: description });

const readBody = (req: IncomingMessage) => new Promise<string>((res, rej) => {
  const cs: Buffer[] = []; req.on("data", (c: Buffer) => cs.push(c));
  req.on("end", () => res(Buffer.concat(cs).toString("utf8"))); req.on("error", rej);
});
const send = (res: ServerResponse, status: number, body: unknown, hdrs: Readonly<Record<string, string>> = {}) => {
  if (res.destroyed || res.writableEnded) return;
  if (status === 204 || body === undefined) { res.writeHead(status, hdrs); res.end(); return; }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...hdrs });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const FIXED: Record<string, FakeGoogleEndpoint> = {
  "GET /o/oauth2/v2/auth": "authorize", "POST /token": "token", "POST /revoke": "revoke", "POST /calendar/v3/channels/stop": "stop",
};
function routeOf(method: string, path: string): { endpoint: FakeGoogleEndpoint; calendarId?: string } | null {
  if (FIXED[`${method} ${path}`]) return { endpoint: FIXED[`${method} ${path}`]! };
  const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(\/watch)?$/.exec(path);
  if (!m) return null;
  let calendarId: string; try { calendarId = decodeURIComponent(m[1]!); } catch { return null; }
  if (m[2] && method === "POST") return { endpoint: "watch", calendarId };
  if (!m[2] && (method === "GET" || method === "POST")) return { endpoint: method === "GET" ? "list" : "insert", calendarId };
  return null;
}
const timeOf = (t: FakeEventInput["start"]) =>
  !t ? null : t.dateTime !== undefined ? Date.parse(t.dateTime) : t.date !== undefined ? Date.parse(`${t.date}T00:00:00Z`) : null;
const shiftT = (t: FakeEventInput["start"], ms: number) =>
  t?.dateTime === undefined ? t : { ...t, dateTime: new Date(Date.parse(t.dateTime) + ms).toISOString() };
type Ans = { status: number; body?: unknown; headers?: Readonly<Record<string, string>> };
type MG = { id: string; refreshToken: string | null; email: string | null; emailVerified: boolean;
  scope: string; revoked: boolean; accessTokens: string[] };
type Code = { challenge: string; redirectUri: string | undefined; expiresAt: number; used: boolean;
  email: string | null; emailVerified: boolean; scope: string; refreshToken: boolean; idToken: boolean };
type Cal = { events: Map<string, { event: FakeEvent; order: number }>; log: string[]; generation: number };
type Key = { eventId: string; instance: number | null };
type Cursor = { calendarId: string; keys: Key[]; offset: number; syncPosition: number; generation: number; singleEvents: boolean };
type Ch = { -readonly [K in keyof FakeChannel]: FakeChannel[K] };

export async function createFakeGoogle(opts: {
  readonly clock: { now(): Date }; readonly clientId?: string; readonly clientSecret?: string;
  readonly accessTokenLifetimeSeconds?: number; readonly channelLifetimeMs?: number;
}): Promise<FakeGoogle> {
  const now = () => opts.clock.now().getTime(), cid = opts.clientId ?? `${hex(6)}-fake.apps.googleusercontent.test`;
  const csec = opts.clientSecret ?? `fake-client-secret-${hex(12)}`, atLife = opts.accessTokenLifetimeSeconds ?? 3599;
  const chLife = opts.channelLifetimeMs ?? 7 * 86_400_000, requests: FakeGoogleRequest[] = [], codes = new Map<string, Code>();
  const scripts = new Map<FakeGoogleEndpoint, FakeGoogleBehaviour[]>(), grants = new Map<string, MG>(), byRt = new Map<string, MG>();
  const byAt = new Map<string, { grant: MG; expiresAt: number }>(), cals = new Map<string, Cal>(), pages = new Map<string, Cursor>();
  const chans = new Map<string, Ch>(); let consent: Consent = {}, pageSize = 2500, emails = 0, order = 0;

  const nextEmail = () => `owner-${++emails}@calendar.test`;
  const apiE = (s: number, r: string, m = "Error."): Ans => ({ status: s, body: googleApiError(s, r, m) });
  const oaE = (s: number, e: string, d = "Error."): Ans => ({ status: s, body: googleOAuthError(e, d) });
  const calSt = (id: string) => cals.get(id) ?? (cals.set(id, { events: new Map(), log: [], generation: 0 }), cals.get(id)!);
  const newGrant = (i: { email: string | null; emailVerified: boolean; scope: string; refreshToken: boolean }) => {
    const g: MG = { id: `grant-${hex(6)}`, refreshToken: i.refreshToken ? `fake-rt.${hex(24)}` : null,
      email: i.email, emailVerified: i.emailVerified, scope: i.scope, revoked: false, accessTokens: [] };
    grants.set(g.id, g); if (g.refreshToken) byRt.set(g.refreshToken, g); return g;
  };
  const mintAt = (g: MG) => {
    const t = `fake-at.${hex(24)}`; g.accessTokens.push(t); byAt.set(t, { grant: g, expiresAt: now() + atLife * 1000 }); return t;
  };
  const liveAt = (b: string | null) => {
    const f = b ? byAt.get(b) : undefined; return !f || f.grant.revoked || now() >= f.expiresAt ? null : f.grant;
  };
  const idTok = (g: MG) => {
    const iat = Math.floor(now() / 1000);
    const claims = { iss: "https://accounts.google.com", aud: cid, azp: cid, sub: g.id, iat, exp: iat + 3600,
      ...(g.email === null ? {} : { email: g.email, email_verified: g.emailVerified }) };
    return `${b64({ alg: "RS256", kid: "fake", typ: "JWT" })}.${b64(claims)}.${Buffer.from("fake-signature").toString("base64url")}`;
  };
  const putEv = (calId: string, input: FakeEventInput): FakeEvent => {
    const c = calSt(calId), prev = c.events.get(input.id);
    const event: FakeEvent = { ...input, status: input.status ?? "confirmed", updated: new Date(now()).toISOString() };
    c.events.set(input.id, { event, order: prev?.order ?? ++order }); c.log.push(input.id); return event;
  };
  const keysOf = (ev: FakeEvent, single: boolean): Key[] =>
    !ev.recurrence || !single ? [{ eventId: ev.id, instance: null }]
      : Array.from({ length: ev.recurrence.count }, (_, instance) => ({ eventId: ev.id, instance }));
  const render = (calId: string, k: Key): Record<string, unknown> | null => {
    const s = calSt(calId).events.get(k.eventId); if (!s) return null;
    const { recurrence: rec, ...ev } = s.event;
    if (k.instance === null)
      return { kind: "calendar#event", ...ev, ...(rec ? { recurrence: [`FAKE;EVERY=${rec.everyMs};COUNT=${rec.count}`] } : {}) };
    if (!rec || k.instance >= rec.count) return null;
    const sh = k.instance * rec.everyMs;
    return { kind: "calendar#event", ...ev, id: `${ev.id}_${k.instance}`, recurringEventId: ev.id,
      start: shiftT(ev.start, sh), end: shiftT(ev.end, sh) };
  };
  const readSync = (tok: string) => {
    if (!tok.startsWith("fake-sync.")) return null;
    try {
      const v = JSON.parse(Buffer.from(tok.slice(10), "base64url").toString("utf8")) as { c?: unknown; p?: unknown; g?: unknown };
      return typeof v.c === "string" && typeof v.p === "number" && typeof v.g === "number" ? { c: v.c, p: v.p, g: v.g } : null;
    } catch { return null; }
  };
  const registerCode: FakeGoogle["registerCode"] = (i) => {
    const code = i.code ?? `fake-code.${hex(16)}`;
    codes.set(code, { challenge: i.codeChallenge, redirectUri: i.redirectUri, expiresAt: now() + 600_000, used: false,
      email: i.email === undefined ? nextEmail() : i.email, emailVerified: i.emailVerified ?? true,
      scope: i.scope ?? DEF_SCOPE, refreshToken: i.refreshToken ?? true, idToken: i.idToken ?? true });
    return code;
  };

  function list(calId: string, q: Readonly<Record<string, string>>): Ans {
    const single = q.singleEvents === "true", max = Math.max(1, Math.min(Number(q.maxResults ?? "250") || 250, 2500, pageSize));
    let cur: Cursor;
    if (q.pageToken !== undefined) {
      const f = pages.get(q.pageToken); if (!f || f.calendarId !== calId) return apiE(400, "invalid", "Invalid page token."); cur = f;
    } else if (q.syncToken !== undefined) {
      if (q.timeMin !== undefined || q.timeMax !== undefined) return apiE(400, "invalid", "syncToken with window.");
      if (q.showDeleted === "false") return apiE(400, "invalid", "showDeleted false.");
      const t = readSync(q.syncToken), cal = calSt(calId);
      if (!t || t.c !== calId) return apiE(400, "invalid", "Invalid sync token.");
      if (t.g < cal.generation || t.p > cal.log.length) return apiE(410, "fullSyncRequired", "Full sync required.");
      const keys = [...new Set(cal.log.slice(t.p))].flatMap((id) => keysOf(cal.events.get(id)!.event, single));
      cur = { calendarId: calId, keys, offset: 0, syncPosition: cal.log.length, generation: cal.generation, singleEvents: single };
    } else {
      const cal = calSt(calId), min = q.timeMin === undefined ? null : Date.parse(q.timeMin);
      const maxT = q.timeMax === undefined ? null : Date.parse(q.timeMax), showDel = q.showDeleted === "true";
      if (Number.isNaN(min) || Number.isNaN(maxT)) return apiE(400, "badRequest", "Bad Request");
      const keys = [...cal.events.values()].sort((a, b) => a.order - b.order).flatMap((s) => keysOf(s.event, single)).filter((k) => {
        const it = render(calId, k); if (!it || (!showDel && it.status === "cancelled")) return false;
        const st = timeOf(it.start as FakeEventInput["start"]), en = timeOf(it.end as FakeEventInput["end"]);
        return !(min !== null && en !== null && en <= min) && !(maxT !== null && st !== null && st >= maxT);
      });
      cur = { calendarId: calId, keys, offset: 0, syncPosition: cal.log.length, generation: cal.generation, singleEvents: single };
    }
    const slice = cur.keys.slice(cur.offset, cur.offset + max), nextOff = cur.offset + slice.length;
    const body: Record<string, unknown> = { kind: "calendar#events", summary: calId, timeZone: "UTC",
      items: slice.map((k) => render(calId, k)).filter((x) => x !== null) };
    if (nextOff < cur.keys.length) {
      const pt = `fake-page.${hex(12)}`; pages.set(pt, { ...cur, offset: nextOff }); body.nextPageToken = pt;
    } else body.nextSyncToken = `fake-sync.${b64({ c: calId, p: cur.syncPosition, g: cur.generation })}`;
    return { status: 200, body };
  }

  function real(ep: FakeGoogleEndpoint, calId: string | undefined, req: FakeGoogleRequest): Ans {
    if (ep === "authorize") {
      const q = req.query;
      if (q.client_id !== cid) return { status: 400, body: "Error 401: invalid_client" };
      const redir = URL.parse(q.redirect_uri ?? ""); if (!redir) return { status: 400, body: "Error 400: redirect_uri_mismatch" };
      if (q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge)
        return { status: 400, body: "Error 400: invalid_request" };
      if (q.state !== undefined) redir.searchParams.set("state", q.state);
      if (consent.deny) redir.searchParams.set("error", "access_denied");
      else {
        const c = consent, code = registerCode({ codeChallenge: q.code_challenge, redirectUri: q.redirect_uri!,
          ...(c.email === undefined ? {} : { email: c.email }), ...(c.scope === undefined ? {} : { scope: c.scope }),
          ...(c.refreshToken === undefined ? {} : { refreshToken: c.refreshToken }) });
        redir.searchParams.set("code", code); redir.searchParams.set("scope", consent.scope ?? DEF_SCOPE);
      }
      return { status: 302, headers: { location: redir.toString() } };
    }
    if (ep === "token") {
      const f = req.form;
      if (f.client_id !== cid || f.client_secret !== csec) return oaE(401, "invalid_client", "Bad client.");
      if (f.grant_type === "authorization_code") {
        const code = f.code ? codes.get(f.code) : undefined;
        if (!code || code.used || now() >= code.expiresAt) return oaE(400, "invalid_grant", "Malformed auth code.");
        if (code.redirectUri !== undefined && f.redirect_uri !== code.redirectUri) return oaE(400, "redirect_uri_mismatch");
        if (!f.code_verifier || createHash("sha256").update(f.code_verifier).digest("base64url") !== code.challenge)
          return oaE(400, "invalid_grant", "Invalid code verifier.");
        code.used = true; const g = newGrant(code);
        return { status: 200, body: { access_token: mintAt(g), expires_in: atLife, scope: g.scope, token_type: "Bearer",
          ...(g.refreshToken ? { refresh_token: g.refreshToken } : {}), ...(code.idToken ? { id_token: idTok(g) } : {}) } };
      }
      if (f.grant_type === "refresh_token") {
        const g = f.refresh_token ? byRt.get(f.refresh_token) : undefined;
        if (!g || g.revoked) return oaE(400, "invalid_grant", "Token revoked.");
        return { status: 200, body: { access_token: mintAt(g), expires_in: atLife, scope: g.scope, token_type: "Bearer" } };
      }
      return oaE(400, "unsupported_grant_type", "Invalid grant_type.");
    }
    if (ep === "revoke") {
      const v = req.form.token ?? req.query.token, g = v ? byRt.get(v) ?? byAt.get(v)?.grant : undefined;
      if (!g || g.revoked) return oaE(400, "invalid_token", "Token expired or revoked");
      g.revoked = true; return { status: 200, body: {} };
    }
    if (!liveAt(req.bearer)) return apiE(401, "authError", "Invalid Credentials");
    if (ep === "list") return list(calId!, req.query);
    if (ep === "insert") {
      const i = req.json as Partial<FakeEventInput> | null;
      if (!i || typeof i !== "object") return apiE(400, "parseError", "Parse Error");
      if (timeOf(i.start) === null || timeOf(i.end) === null) return apiE(400, "required", "Missing time.");
      const id = i.id ?? hex(13);
      if (typeof id !== "string" || !EVENT_ID.test(id)) return apiE(400, "invalid", "Invalid resource id.");
      if (calSt(calId!).events.has(id)) return apiE(409, "duplicate", "Already exists.");
      return { status: 200, body: { kind: "calendar#event", ...putEv(calId!, { ...i, id } as FakeEventInput) } };
    }
    if (ep === "watch") {
      const i = req.json as { id?: unknown; type?: unknown; address?: unknown; token?: unknown } | null;
      if (!i || typeof i.id !== "string" || !i.id.length) return apiE(400, "required", "Channel id required.");
      if (i.type !== "web_hook") return apiE(400, "invalid", "Unknown channel type.");
      if (typeof i.address !== "string" || !/^https?:\/\//.test(i.address)) return apiE(400, "invalid", "Invalid address.");
      if (chans.has(i.id)) return apiE(400, "channelIdNotUnique", "Channel id not unique.");
      const ch: Ch = { id: i.id, resourceId: `fake-resource-${hex(8)}`, calendarId: calId!, address: i.address,
        token: typeof i.token === "string" ? i.token : null, expiration: now() + chLife, stopped: false, messages: 0 };
      chans.set(ch.id, ch);
      return { status: 200, body: { kind: "api#channel", id: ch.id, resourceId: ch.resourceId, expiration: String(ch.expiration),
        resourceUri: `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId!)}/events?alt=json`,
        ...(ch.token === null ? {} : { token: ch.token }) } };
    }
    const i = req.json as { id?: unknown; resourceId?: unknown } | null;
    const ch = i && typeof i.id === "string" ? chans.get(i.id) : undefined;
    if (!ch || ch.stopped || ch.resourceId !== i?.resourceId) return apiE(404, "notFound", "Channel not found.");
    ch.stopped = true; return { status: 204 };
  }

  async function act(b: FakeGoogleBehaviour | undefined, route: { endpoint: FakeGoogleEndpoint; calendarId?: string },
    req: FakeGoogleRequest, res: ServerResponse): Promise<void> {
    if (!b) { const a = real(route.endpoint, route.calendarId, req); return send(res, a.status, a.body, a.headers); }
    if (b === "drop") { res.socket?.destroy(); return; }
    if ("hold" in b) { b.reached?.(); await b.hold; return act(b.then, route, req, res); }
    if ("huge" in b) {
      const hd = '{"items":[],"pad":"';
      return send(res, b.status ?? 200, `${hd}${"a".repeat(Math.max(0, b.huge - hd.length - 2))}"}`);
    }
    const oa = route.endpoint === "token" || route.endpoint === "revoke" || route.endpoint === "authorize", m = ERR[b.status];
    return send(res, b.status, b.body !== undefined ? b.body
      : oa ? googleOAuthError(b.reason ?? m?.[2] ?? "server_error") : googleApiError(b.status, b.reason ?? m?.[1] ?? "unknown"), b.headers);
  }

  const server = createServer((req, res) => {
    res.on("error", () => {});
    void (async () => {
      const raw = await readBody(req), url = new URL(req.url ?? "/", "http://127.0.0.1"), method = req.method ?? "";
      const route = routeOf(method, url.pathname), ct = String(req.headers["content-type"] ?? "");
      const form = ct.startsWith("application/x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(raw)) : {};
      let json: unknown; if (ct.startsWith("application/json")) try { json = JSON.parse(raw); } catch { json = undefined; }
      const auth = req.headers.authorization, bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : null;
      const grantId = (bearer ? byAt.get(bearer)?.grant.id : undefined)
        ?? (form.refresh_token ? byRt.get(form.refresh_token)?.id : undefined) ?? null;
      const rec: FakeGoogleRequest = { endpoint: route?.endpoint ?? null, method, path: url.pathname, headers: req.headers,
        query: Object.fromEntries(url.searchParams), raw, form, json, bearer, grantId, at: now() };
      requests.push(rec);
      if (!route) return send(res, 404, googleApiError(404, "notFound", "Not Found"));
      return act(scripts.get(route.endpoint)?.shift(), route, rec, res);
    })().catch(() => { res.socket?.destroy(); });
  });
  server.on("connection", (s) => s.on("error", () => {}));
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function notify(id: string, st?: "sync" | "exists" | "not_exists"): Promise<number> {
    const ch = chans.get(id); if (!ch) throw new Error(`fake Google: no channel ${id}`);
    if (ch.stopped || now() >= ch.expiration) throw new Error(`fake Google: channel ${id} is closed`);
    const num = ++ch.messages;
    const res = await fetch(ch.address, { method: "POST", redirect: "manual", headers: {
      "X-Goog-Channel-ID": ch.id, ...(ch.token === null ? {} : { "X-Goog-Channel-Token": ch.token }),
      "X-Goog-Channel-Expiration": new Date(ch.expiration).toUTCString(), "X-Goog-Resource-ID": ch.resourceId,
      "X-Goog-Resource-URI": `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(ch.calendarId)}/events?alt=json`,
      "X-Goog-Resource-State": st ?? (num === 1 ? "sync" : "exists"), "X-Goog-Message-Number": String(num),
    } });
    await res.arrayBuffer().catch(() => {}); return res.status;
  }

  return {
    baseUrl, clientId: cid, clientSecret: csec, registerCode, setConsent: (n) => { consent = { ...n }; }, notify, requests,
    clientConfig: (o = {}) =>
      ({ clientId: cid, clientSecret: csec, oauthBaseUrl: baseUrl, tokenBaseUrl: baseUrl, apiBaseUrl: baseUrl, ...o }),
    issueGrant(i = {}) {
      const g = newGrant({ email: i.email === undefined ? nextEmail() : i.email, emailVerified: true,
        scope: i.scope ?? DEF_SCOPE, refreshToken: true });
      return { grantId: g.id, refreshToken: g.refreshToken!, accessToken: mintAt(g) };
    },
    revokeGrant(v) {
      const g = byRt.get(v) ?? byAt.get(v)?.grant; if (!g) throw new Error("fake Google: unknown token"); g.revoked = true;
    },
    expireAccessTokens() { for (const e of byAt.values()) e.expiresAt = Math.min(e.expiresAt, now()); },
    grants: () => [...grants.values()].map((g) => ({ id: g.id, refreshToken: g.refreshToken,
      email: g.email, scope: g.scope, revoked: g.revoked, accessTokens: [...g.accessTokens] })),
    calendar(calId) {
      const c = calSt(calId);
      return { id: calId, put: (e) => putEv(calId, e), get: (id) => c.events.get(id)?.event,
        remove(id) {
          const f = c.events.get(id); if (!f) throw new Error(`fake Google: no event ${id} in ${calId}`);
          putEv(calId, { ...f.event, status: "cancelled" });
        },
        events: () => [...c.events.values()].sort((a, b) => a.order - b.order).map((s) => s.event),
        get position() { return c.log.length; } };
    },
    expireSyncTokens(calId) { for (const [id, c] of cals) if (!calId || id === calId) c.generation += 1; },
    setPageSize(n) { if (!Number.isInteger(n) || n < 1) throw new Error("fake Google: page size must be positive"); pageSize = n; },
    failNext(ep, ...b) { scripts.set(ep, [...(scripts.get(ep) ?? []), ...b]); },
    requestsTo: (ep) => requests.filter((r) => r.endpoint === ep),
    channels: () => [...chans.values()].map((c) => ({ ...c })),
    channel(id) { const c = chans.get(id); return c ? { ...c } : undefined; },
    async notifyCalendar(calId) {
      const out: number[] = [];
      for (const c of chans.values()) if (c.calendarId === calId && !c.stopped && now() < c.expiration) out.push(await notify(c.id));
      return out;
    },
    close() { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); },
  };
}
