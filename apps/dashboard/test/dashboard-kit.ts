// Shared test harnesses and compact helpers for dashboard test files in lane T12.
import { createHash } from "node:crypto";
import type { ReactNode } from "react";
import { expect } from "vitest";
import {
  DEFAULT_FOLLOW_UP_SETTINGS, defaultAgentKindSettings, type AgentKindStatus, type FollowUpStatus, type TemplateRevision,
  type TemplatedKind,
} from "@zs/contracts";
import type { ApiError } from "../src/lib/api/errors";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import { SHOWROOM_ID } from "../src/lib/api/demo/seed";
import { createLiveHarness, Jar, setCookies, signInThroughLink, type UpstreamCall } from "./helpers/live";
import { renderScreen, type RenderOptions } from "./helpers/render";

export const DEMO_NOW = new Date("2026-10-18T13:00:00.000Z");
export const MISSING_ID = "0b0b0b0b-1c1c-4d2d-8e3e-4f4f4f4f4f4f";
export const DEMO_WEEK = { from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z", zone: "America/New_York" };
export const AGENT_ID = "703cddeb-3f35-8dec-8397-426f06fb05ee";
export const TEMPLATE_USER = "9a1b3c5d-7e9f-4a1b-8c2d-000000000001";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
export const sentHeaders = (call: UpstreamCall) => new Headers(call.init.headers);
export const sentBody = (call: UpstreamCall) =>
  JSON.parse(new TextDecoder().decode(call.init.body as ArrayBuffer)) as Record<string, unknown>;
export const errCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
export const apiErr = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: code, details: {} } }, { status, headers });
export const redirectTo = (query: string, headers: Record<string, string> = {}) => async () =>
  new Response(null, { status: 303, headers: { Location: `https://app.haldenrowe.example/elsewhere?${query}`, ...headers } });
export const cookieHeader = (jar: Jar, extra: Record<string, string> = {}) =>
  [jar.header(), ...Object.entries(extra).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join("; ");
export const has = (s: string, ...parts: string[]) => { for (const p of parts) expect(s, p).toContain(p); };
export const lacks = (s: string, ...parts: string[]) => { for (const p of parts) expect(s, p).not.toContain(p); };
export const noCookies = (res: Response, ...names: string[]) => {
  const c = setCookies(res);
  for (const n of names) expect(c.has(n), n).toBe(false);
};
export const ckAttrs = (res: Response, name: string, ...resList: RegExp[]) => {
  const hdr = setCookies(res).get(name)!.header;
  for (const re of resList) expect(hdr, name).toMatch(re);
  return hdr;
};
export const ckCleared = (res: Response, pathRe: RegExp, ...names: string[]) => {
  const c = setCookies(res);
  for (const n of names) { expect(c.get(n)?.value, n).toBeNull(); expect(c.get(n)?.header, n).toMatch(pathRe); }
};

export async function signedInOwner(options?: Parameters<typeof createLiveHarness>[0]) {
  const harness = createLiveHarness(options);
  return { harness, jar: await signInThroughLink(harness) };
}

export function expectLanding(res: Response, prefix = "/account/connections?"): Record<string, string> {
  expect([res.status, res.headers.get("cache-control"), res.headers.get("referrer-policy")]).toEqual([303, "no-store", "no-referrer"]);
  const loc = res.headers.get("location")!;
  expect(loc.startsWith(prefix), loc).toBe(true);
  return Object.fromEntries(new URLSearchParams(loc.slice(loc.indexOf("?") + 1)));
}

let keySeq = 0;
export const freshKey = (prefix = "k") => ({ idempotencyKey: `${prefix}-${++keySeq}` });
export const fail = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as ApiError);
export const failure = fail;

export function demoKit(now = DEMO_NOW) {
  let ids = 0;
  const clock = { at: now };
  const api = createDemoAdapter({
    clock: { now: () => clock.at },
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  const bookFree = async (resourceId = SHOWROOM_ID) => {
    const { slots } = await api.getSlots({ resourceId, ...DEMO_WEEK });
    return api.createBooking({ resourceId, startsAt: slots[0]!.startsAt }, freshKey("bk"));
  };
  return { api, clock, key: () => freshKey("t"), bookFree };
}

export const uuid = (n: number) => `2a4c6e80-1b3d-4f5a-9c7e-${String(n).padStart(12, "0")}`;
export const renderClean = (node: ReactNode, opts?: RenderOptions) => renderScreen(node, opts).replaceAll("<!-- -->", "");
export const stripHtml = (html: string) => html.replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ")
  .replaceAll("&#x27;", "'").replaceAll("&quot;", "\"").replaceAll("&amp;", "&").replace(/\s+/g, " ");
export const btnAttrs = (html: string, label: string) =>
  html.match(new RegExp(`<button([^>]*)>(?:(?!</button>).)*?${label}`))?.[1] ?? null;

export const followUpStatus = (patch: Partial<FollowUpStatus> = {}): FollowUpStatus => ({
  settings: { ...DEFAULT_FOLLOW_UP_SETTINGS, enabled: true, timeZone: "America/New_York" },
  revision: 1, updatedAt: null, killed: null, globalKilled: false, canDraft: true, blockedBy: null,
  costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false, ...patch,
});
export const kindStatus = (kind: TemplatedKind = "appointment_reminder", patch: Partial<AgentKindStatus> = {}): AgentKindStatus => ({
  agentKind: kind, settings: { ...defaultAgentKindSettings(kind), timeZone: "America/New_York" },
  revision: 0, updatedAt: null, killed: null, globalKilled: false, canRun: false, blockedBy: "disabled",
  costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false, ...patch,
});
export const templateRev = (patch: Partial<TemplateRevision> = {}): TemplateRevision => ({
  id: "00000000-0000-4000-8000-000000000101", revision: 1, channel: "email", purpose: "transactional",
  subject: "See you soon", body: "Hi {customer_first_name}", variables: ["customer_first_name"], timingHours: 24,
  contentDigest: "a".repeat(64), createdBy: TEMPLATE_USER, createdAt: "2026-10-20T12:00:00.000Z", current: true,
  standing: null, pendingApprovalId: null, approved: false, ...patch,
});
