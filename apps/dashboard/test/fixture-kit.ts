import { expect } from "vitest";
import { createDemoAdapter } from "../src/lib/api/demo/adapter";
import type { ApiError } from "../src/lib/api/errors";
import { createHttpClient } from "../src/lib/api/http-client";

export const ACTION_ID = "a1b2c3d4-1a3f-4b5c-9d7e-000000000001";
export const TENANT_ID = "6f1c2a9e-3b4d-4e8f-9a1b-2c3d4e5f6a70";
export const USER_ID = "9a1b3c5d-7e9f-4a1b-8c2d-000000000001";
export const CONTACT_ID = "5e0c1a2b-7d3f-4c8a-9b1e-000000000001";
export const RESOURCE_ID = "3c1e5a7b-9d2f-4e6a-8b1c-000000000001";
export const BOOKING_ID = "3c1e5a7b-9d2f-4e6a-8b1c-0000000000b1";
export const DEAL_ID = "d3a17b5c-2e4f-4a6b-8c9d-000000000001";
export const ITEM_ID = "1f4e6a8c-3b5d-4e7f-8a9b-000000000001";
export const PIPELINE_ID = "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e01";
export const [STAGE_A, STAGE_B] = ["2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e02", "2a4c6e80-1b3d-4f5a-9c7e-0d2f4a6c8e03"];
export const CONN_ID = "b7d9f1a3-5c7e-4a9b-8d1f-000000000001";
export const ZERO_ID = "00000000-0000-4000-8000-000000000000";
export const NY = "America/New_York";
export const [INVALID, NF, FB] = [{ kind: "invalid_response" }, { kind: "not_found" }, { kind: "forbidden" }];
export const uid = (n: number, p = "00000000-0000-4000-8000") => `${p}-${String(n).padStart(12, "0")}`;
export const ikey = (n: number) => ({ idempotencyKey: uid(n) });
export const mkKeys = (p = "k") => { let n = 0; return () => ({ idempotencyKey: `${p}-${++n}` }); };

export function makeDemo(now = new Date("2026-10-20T13:00:00.000Z")) {
  let [ids, clock] = [0, now];
  const api = createDemoAdapter({ clock: { now: () => clock }, newId: () => uid(++ids) });
  return Object.assign(api, { advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } });
}
export type DemoWithClock = ReturnType<typeof makeDemo>;
export const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as ApiError);
export const errOf = (p: Promise<unknown>) => p.then(() => { throw new Error("expected rejection"); }, (e: unknown) => e as ApiError);
export const rej = (p: Promise<unknown>, m: Record<string, unknown>) => expect(p).rejects.toMatchObject(m);
export const expectFail = async (p: Promise<unknown>, m: Record<string, unknown>, msg?: string) =>
  expect(await failure(p), msg).toMatchObject(m);
export const expectFails = async (ps: readonly (readonly [Promise<unknown>, Record<string, unknown>])[]) => {
  for (const [p, m] of ps) await expectFail(p, m);
};
export const expectHas = (t: string, parts: readonly string[]) => parts.forEach((s) => expect(t).toContain(s));
export const expectLacks = (t: string, parts: readonly (string | RegExp)[]) =>
  parts.forEach((p) => p instanceof RegExp ? expect(t).not.toMatch(p) : expect(t).not.toContain(p));

export interface HttpCall { url: URL; rawUrl: string; init: RequestInit }
export function httpClient(responses: (Response | Error)[], opts: { baseUrl?: string; token?: string | null } = {}) {
  const [calls, queue, tok] = [[] as HttpCall[], [...responses], opts.token];
  const api = createHttpClient({
    baseUrl: opts.baseUrl ?? "/api", ...(tok !== undefined ? { getToken: () => tok } : {}),
    fetch: async (input, init) => {
      const rawUrl = String(input);
      calls.push({ url: new URL(rawUrl, "http://127.0.0.1:3218"), rawUrl, init: init ?? {} });
      const next = queue.shift();
      if (!next) throw new Error("no response queued");
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { api, calls };
}
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
export const apiErr = (status: number, code: string, details: Record<string, unknown> = {}, message = "x") =>
  json(status, { error: { code, message, details } });
export const conflict = (d: Record<string, unknown>, m = "Request conflicts with the current state") => apiErr(409, "Conflict", d, m);
export const [notFound, forbidden] = [(m = "Not found") => apiErr(404, "NotFound", {}, m), () => apiErr(403, "Forbidden")];
export const act = <T,>(result: T, extra: Record<string, unknown> = {}) => ({ actionId: ACTION_ID, result, ...extra });
export const pageOf = <T,>(items: T[], nextCursor: string | null = null, limit = 100) =>
  ({ items, limit, offset: 0, nextOffset: null, nextCursor });
export const hdr = (c: HttpCall | undefined) => (c?.init.headers ?? {}) as Record<string, string>;
export const reqBody = (c: HttpCall | undefined) => JSON.parse(String(c?.init.body));
export interface CallOpts { body?: unknown; key?: string; noKey?: boolean; cache?: RequestCache; contentType?: string }
export function expectCall(c: HttpCall | undefined, method: string, path: string, o: CallOpts = {}) {
  expect(c).toBeDefined();
  expect(c!.init.method).toBe(method);
  expect(path.includes("?") ? `${c!.url.pathname}${c!.url.search}` : c!.url.pathname).toBe(path);
  if (o.cache) expect(c!.init.cache).toBe(o.cache);
  if (o.key !== undefined) expect(hdr(c)["Idempotency-Key"]).toBe(o.key);
  if (o.noKey) expect(hdr(c)["Idempotency-Key"]).toBeUndefined();
  if (o.contentType) expect(hdr(c)["Content-Type"]).toBe(o.contentType);
  if (o.body !== undefined) expect(reqBody(c)).toEqual(o.body);
}
export const expectCalls = (calls: HttpCall[], specs: ([string, string] | [string, string, CallOpts])[]) =>
  specs.forEach(([m, p, o], i) => expectCall(calls[i], m, p, o));
export const stripComments = (html: string) => html.replaceAll("<!-- -->", "");
export const plainText = (html: string) =>
  stripComments(html).replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replaceAll("&amp;", "&").replace(/\s+/g, " ");
export const bookingRow = (over: Record<string, unknown> = {}) => ({
  id: BOOKING_ID, tenantId: TENANT_ID, resourceId: RESOURCE_ID,
  startsAt: "2026-10-19T14:00:00.000Z", endsAt: "2026-10-19T14:30:00.000Z",
  occupiedStartsAt: "2026-10-19T14:00:00.000Z", occupiedEndsAt: "2026-10-19T14:30:00.000Z",
  bufferBeforeMinutes: 0, bufferAfterMinutes: 0, status: "confirmed", createdAt: "2026-10-18T12:00:00.000Z", ...over,
});
export const contactRow = (n: number, displayName: string | null, over: Record<string, unknown> = {}) => ({
  id: uid(n, "5e0c1a2b-7d3f-4c8a-9b1e"), tenantId: TENANT_ID, displayName, email: null, phone: null,
  consent: { email: null, sms: null }, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z", ...over,
});
export const dealBase = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n, "d0a1b2c3-7d3f-4c8a-9b1e"), tenantId: TENANT_ID, contactId: CONTACT_ID, pipelineId: PIPELINE_ID, stageId: STAGE_A,
  title: `Deal ${n}`, revision: 1, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z", ...over,
});
export const dealRow = (n: number, over: Record<string, unknown> = {}) =>
  ({ ...dealBase(n), value: null, leadSource: null, wonAt: null, ...over });
export const approvalRow = (id: string, actionType: string, target: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id, tenantId: TENANT_ID, actionType, target, payload: {}, summary: "x", status: "pending", standing: "pending",
  requestedBy: USER_ID, requestedAt: "2026-10-20T12:00:00.000Z", expiresAt: "2026-10-20T12:00:00.000Z",
  decidedBy: null, decidedAt: null, decisionNote: null, revokedBy: null, revokedAt: null, revokeNote: null, executedActionId: null, ...over,
});
