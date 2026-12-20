// Shared test harnesses and compact helpers for dashboard test files in lane T12.
import { createHash } from "node:crypto";
import type { ReactNode } from "react";
import { expect } from "vitest";
import {
  DEFAULT_FOLLOW_UP_SETTINGS, defaultAgentKindSettings, type AgentKindStatus, type BusinessProfile, type CalendarConnection,
  type FollowUpStatus, type TemplateRevision, type TemplatedKind,
} from "@zs/contracts";
import type { ContactRecord, ResourceSummary } from "../src/lib/api";
import type { ApiError } from "../src/lib/api/errors";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import { DEMO_BUSINESS, DEMO_TENANT_ID, SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { proxyApiRequest } from "../src/lib/server/api-proxy";
import { AUTH_COOKIE } from "../src/lib/server/supabase";
import { createLiveHarness, Jar, ORIGIN, setCookies, signInThroughLink, type LiveHarness, type UpstreamCall } from "./helpers/live";
import { renderScreen, type RenderOptions } from "./helpers/render";

export const DEMO_NOW = new Date("2026-10-18T13:00:00.000Z"), MISSING_ID = "0b0b0b0b-1c1c-4d2d-8e3e-4f4f4f4f4f4f";
export const DEMO_WEEK = { from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z", zone: "America/New_York" };
export const AGENT_ID = "703cddeb-3f35-8dec-8397-426f06fb05ee", TEMPLATE_USER = "9a1b3c5d-7e9f-4a1b-8c2d-000000000001";
export const UNSET = { ok: false as const, problem: "unset" as const };
export type ApiFn = LiveHarness["api"];
export const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
export const hdr = (call: UpstreamCall, name: string) => new Headers(call.init.headers).get(name);
export const sentBody = (call: UpstreamCall) =>
  JSON.parse(new TextDecoder().decode(call.init.body as ArrayBuffer)) as Record<string, unknown>;
export const errCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
export const apiErr = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: code, details: {} } }, { status, headers });
export const errApi = (status: number, code: string, h?: Record<string, string>): ApiFn => async () => apiErr(status, code, h);
export const okJson = (v: unknown): ApiFn => async () => Response.json(v);
export const boomApi: ApiFn = async () => { throw new TypeError("fetch failed"); };
export const runApi = async <T>(h: Pick<LiveHarness, "api">, api: ApiFn, fn: () => Promise<T>) => { h.api = api; return fn(); };
export const redirectTo = (query: string, headers: Record<string, string> = {}) => async () =>
  new Response(null, { status: 303, headers: { Location: `https://app.haldenrowe.example/elsewhere?${query}`, ...headers } });
export const liveReq = (path: string, method = "GET", jar: Jar | null = null, body?: unknown,
  extra: Record<string, string> = {}, h: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, {
  method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  headers: {
    ...(jar ? { Cookie: [jar.header(), ...Object.entries(extra).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join("; ") } : {}),
    ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...h,
  },
});
export const proxyReq = (h: LiveHarness, jar: Jar | null, method: string, path: string, body?: unknown,
  headers: Record<string, string> = {}, extra: Record<string, string> = {}, setup: Parameters<typeof proxyApiRequest>[2] = h.setup) =>
  proxyApiRequest(liveReq(`/api/${path}`, method, jar, body, extra, headers), path.split("/"), setup);
export const httpsSetup = (h: LiveHarness) => ({ ok: true as const, config: { ...h.config, trustProxy: true } });
export const has = (s: string, ...parts: string[]) => { for (const p of parts) expect(s, p).toContain(p); };
export const lacks = (s: string, ...parts: string[]) => { for (const p of parts) expect(s, p).not.toContain(p); };
export const matches = (s: string, ...res: RegExp[]) => { for (const r of res) expect(s, r.source).toMatch(r); };
export const lacksRe = (s: string, ...res: RegExp[]) => { for (const r of res) expect(s, r.source).not.toMatch(r); };
export const esc = (s: string) => s.replaceAll("&", "&amp;");
export const ckVal = (res: Response, name: string) => setCookies(res).get(name)?.value;
export const hasAuthCk = (res: Response) => [...setCookies(res).keys()].some((n) => n.startsWith(AUTH_COOKIE));
export const noCookies = (res: Response, ...names: string[]) => {
  const c = setCookies(res); for (const n of names) expect(c.has(n), n).toBe(false);
};
export const ckAttrs = (res: Response, name: string, ...resList: RegExp[]) => {
  const h = setCookies(res).get(name)!.header; for (const re of resList) expect(h, name).toMatch(re); return h;
};
export const ckCleared = (res: Response, pathRe: RegExp, ...names: string[]) => {
  const c = setCookies(res);
  for (const n of names) { expect(c.get(n)?.value, n).toBeNull(); expect(c.get(n)?.header, n).toMatch(pathRe); }
};
export const expectDropAuth = (res: Response, pathRe: RegExp, ...names: string[]) => {
  expect(res.status).toBe(401); ckCleared(res, pathRe, ...names); expect(hasAuthCk(res)).toBe(true);
};
export async function signedInOwner(options?: Parameters<typeof createLiveHarness>[0]) {
  const harness = createLiveHarness(options); return { harness, jar: await signInThroughLink(harness) };
}
export function expectLanding(res: Response, prefix = "/account/connections?"): Record<string, string> {
  expect([res.status, res.headers.get("cache-control"), res.headers.get("referrer-policy")]).toEqual([303, "no-store", "no-referrer"]);
  const loc = res.headers.get("location")!; expect(loc.startsWith(prefix), loc).toBe(true);
  return Object.fromEntries(new URLSearchParams(loc.slice(loc.indexOf("?") + 1)));
}
export async function verifyBoundStart(opts: {
  h: LiveHarness; jar: Jar; cookie: string; pathRe: RegExp; url: string; authUrl: string; baseBody: Record<string, unknown>;
  start: (j: Jar, body: unknown, extra?: Record<string, string>, h?: Record<string, string>,
    setup?: LiveHarness["setup"]) => Promise<Response>;
  extraCookies?: string[];
}) {
  const { h, jar, cookie, pathRe, url, authUrl, baseBody, start } = opts, cks = [cookie, ...(opts.extraCookies ?? [])];
  const res = await start(jar, { ...baseBody, browserBinding: "spoof" }), key = ckVal(res, cookie)!;
  expect([res.status, await res.json(), /^[A-Za-z0-9_-]{43}$/.test(key)]).toEqual([200, { authorizeUrl: authUrl }, true]);
  for (const n of cks) expect(ckAttrs(res, n, pathRe, /; Max-Age=600(;|$)/, /; HttpOnly/, /; SameSite=Lax/)).not.toMatch(/; Secure/);
  const s = h.apiCalls.at(-1)!;
  expect([s.url, hdr(s, "idempotency-key"), sentBody(s), JSON.stringify(s.init).includes(key)])
    .toEqual([url, "k-1", { ...baseBody, browserBinding: sha256(key) }, false]);
  jar.apply(res);
  expect([ckVal(await start(jar, baseBody), cookie), sentBody(h.apiCalls.at(-1)!).browserBinding]).toEqual([key, sha256(key)]);
  expect(ckVal(await start(await signInThroughLink(h), baseBody), cookie)).not.toBe(key);
  const fresh = ckVal(await start(jar, baseBody, { [cookie]: "short" }), cookie)!;
  expect([/^[A-Za-z0-9_-]{43}$/.test(fresh), sentBody(h.apiCalls.at(-1)!).browserBinding]).toEqual([true, sha256(fresh)]);
  const sec = await start(jar, baseBody, {}, { "X-Forwarded-Proto": "https" }, httpsSetup(h));
  for (const n of cks) ckAttrs(sec, n, /; Secure/);
  return res;
}
let keySeq = 0;
export const freshKey = (prefix = "k") => ({ idempotencyKey: `${prefix}-${++keySeq}` });
export const fail = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as ApiError);
export const expectFail = async (p: Promise<unknown>, patch: Record<string, unknown>, msg?: string) =>
  expect(await fail(p), msg).toMatchObject(patch);
export const expectFails = async (pairs: Array<[Promise<unknown>, Record<string, unknown>]>) => {
  for (const [p, m] of pairs) expect(await fail(p)).toMatchObject(m);
};
export function demoKit(now = DEMO_NOW) {
  let ids = 0; const clock = { at: now };
  const api = createDemoAdapter({
    clock: { now: () => clock.at }, newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  const bookFree = async (resourceId = SHOWROOM_ID) =>
    api.createBooking({ resourceId, startsAt: (await api.getSlots({ resourceId, ...DEMO_WEEK })).slots[0]!.startsAt }, freshKey("bk"));
  return { api, clock, key: () => freshKey("t"), bookFree };
}
export const uuid = (n: number) => `2a4c6e80-1b3d-4f5a-9c7e-${String(n).padStart(12, "0")}`;
export const renderClean = (node: ReactNode, opts?: RenderOptions) => renderScreen(node, opts).replaceAll("<!-- -->", "");
export const renderData = (node: ReactNode, entries: Array<[readonly unknown[], unknown]>, opts?: Omit<RenderOptions, "fill">) =>
  renderClean(node, { ...opts, fill: (c) => { for (const [k, v] of entries) c.setQueryData(k, v); } });
export const stripHtml = (html: string) => html.replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ")
  .replaceAll("&#x27;", "'").replaceAll("&quot;", "\"").replaceAll("&amp;", "&").replace(/\s+/g, " ");
export const btnAttrs = (html: string, label: string) =>
  html.match(new RegExp(`<button([^>]*)>(?:(?!</button>).)*?${label}`))?.[1] ?? null;
export const followUpStatus = (patch: Partial<FollowUpStatus> = {}): FollowUpStatus => ({
  settings: { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true, timeZone: "America/New_York" }, revision: 1, updatedAt: null, killed: null,
  globalKilled: false, canDraft: true, blockedBy: null, costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false, ...patch,
});
export const kindStatus = (kind: TemplatedKind = "appointment_reminder", patch: Partial<AgentKindStatus> = {}): AgentKindStatus => ({
  agentKind: kind, settings: { ...defaultAgentKindSettings(kind), timeZone: "America/New_York" }, revision: 0, updatedAt: null,
  killed: null, globalKilled: false, canRun: false, blockedBy: "disabled", costSpentMicros: 0, costCapMicros: 1_000_000,
  costWarning: false, ...patch,
});
export const templateRev = (patch: Partial<TemplateRevision> = {}): TemplateRevision => ({
  id: "00000000-0000-4000-8000-000000000101", revision: 1, channel: "email", purpose: "transactional", subject: "See you soon",
  body: "Hi {customer_first_name}", variables: ["customer_first_name"], timingHours: 24, contentDigest: "a".repeat(64),
  createdBy: TEMPLATE_USER, createdAt: "2026-10-20T12:00:00.000Z", current: true, standing: null, pendingApprovalId: null,
  approved: false, ...patch,
});
export const businessFixture = (change: Partial<BusinessProfile> = {}): BusinessProfile => ({
  displayName: DEMO_BUSINESS, legalName: null, phoneE164: null, timeZone: null, currency: "USD", postalAddress: null, description: null,
  services: [], hours: null, tone: null, policies: [], factMarks: {}, revision: 1, updatedAt: "2026-10-23T10:00:00.000Z", ...change,
});
export const calConnFixture = (id: string, resourceId: string, status: CalendarConnection["status"],
  createdAt = "2026-10-20T12:00:00.000Z"): CalendarConnection => ({
  id, provider: "google", resourceId, calendarId: "primary", accountEmail: "owner@example.com",
  status, lastSyncedAt: null, lastError: null, createdAt,
});
export const studioResource = (id = uuid(1), name: string | null = "Studio"): ResourceSummary =>
  ({ id, name, timeZone: "America/Chicago", slotLengthMinutes: 60 });
export const contactFixture = (patch: Partial<ContactRecord> = {}): ContactRecord => ({
  id: uuid(31), tenantId: DEMO_TENANT_ID, displayName: null, email: null, phone: null,
  consent: { email: null, sms: null }, createdAt: "2026-10-01T02:00:00.000Z", updatedAt: "2026-10-01T02:00:00.000Z", ...patch,
});
