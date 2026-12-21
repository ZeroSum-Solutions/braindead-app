// Google Calendar (G-1, G-2, G-5) and managed-tier connection (C-4, C-5, C-13) HTTP routes.
import { describe, expect, it } from "vitest";
import {
  act, apiErr, CONN_ID, conflict, expectCalls, FB, forbidden, httpClient, ikey, INVALID, json, NF, notFound, rej, RESOURCE_ID,
} from "./fixture-kit";

const GRANT_ID = "g".repeat(43);
const gConn = { id: CONN_ID, provider: "google", resourceId: RESOURCE_ID, calendarId: "primary", accountEmail: "owner@haldenrowe.example",
  status: "active", lastSyncedAt: "2026-10-20T12:00:00.000Z", lastError: null, createdAt: "2026-10-19T12:00:00.000Z" };
const mConn = { id: CONN_ID, toolkit: "shopify", accountLabel: "Halden Rowe", accountDomain: "halden-rowe.myshopify.com",
  status: "active", reauthorizeReason: null, revokeFailed: false, readBlocked: false, lastCheckedAt: "2026-11-06T12:00:00.000Z",
  createdAt: "2026-11-05T12:00:00.000Z" };
const checkErrs = async (fn: (r: Response) => Promise<unknown>, cases: readonly (readonly [Response, Record<string, unknown>])[]) => {
  for (const [res, exp] of cases) await rej(fn(res), exp);
};

describe("http client: Google Calendar & managed connections", () => {
  it("lists/starts/confirms/discards/disconnects Google Calendar and checks keys/errors", async () => {
    const auth = "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y", off = { ...gConn, status: "disconnecting" };
    const pend = { grantId: GRANT_ID, resourceId: RESOURCE_ID, accountEmail: gConn.accountEmail, expiresAt: "2026-10-20T13:10:00.000Z" };
    const { api, calls } = httpClient([
      json(200, { items: [gConn] }), json(200, { items: [{ ...gConn, status: "paused" }] }),
      json(200, { authorizeUrl: auth }), json(200, { authorizeUrl: "javascript:alert(1)" }), json(200, act(off)),
      json(200, pend), notFound(), json(200, { ...pend, accountEmail: null }), forbidden(),
      json(200, { ...pend, expiresAt: "soon" }), json(200, gConn), new Response(null, { status: 204 }),
      new Response(null, { status: 204 }), forbidden(), json(200, { ok: true }),
    ]);
    expect(await api.listCalendarConnections()).toEqual([gConn]);
    await rej(api.listCalendarConnections(), INVALID);
    expect(await api.startGoogleConnect(RESOURCE_ID, ikey(1))).toEqual({ authorizeUrl: auth });
    await rej(api.startGoogleConnect(RESOURCE_ID, ikey(5)), INVALID);
    expect([await api.disconnectCalendar(CONN_ID, ikey(6)), await api.getPendingGoogleConnect(), await api.getPendingGoogleConnect(),
      await api.getPendingGoogleConnect()]).toEqual([off, pend, null, { ...pend, accountEmail: null }]);
    await rej(api.getPendingGoogleConnect(), { ...FB, status: 403 });
    await rej(api.getPendingGoogleConnect(), INVALID);
    expect(await api.confirmGoogleConnect(GRANT_ID)).toEqual(gConn);
    await rej(api.confirmGoogleConnect(GRANT_ID), { ...INVALID, status: 204 });
    await expect(api.discardGoogleConnect()).resolves.toBeUndefined();
    await rej(api.discardGoogleConnect(), { ...FB, status: 403 });
    await rej(api.discardGoogleConnect(), INVALID);
    expectCalls([0, 2, 4, 5, 10, 12].map((i) => calls[i]!), [
      ["GET", "/api/v1/calendar/connections", { cache: "no-store" }],
      ["POST", "/api/v1/calendar/google/connect", { key: ikey(1).idempotencyKey, body: { resourceId: RESOURCE_ID } }],
      ["POST", `/api/v1/calendar/connections/${CONN_ID}/disconnect`, { key: ikey(6).idempotencyKey, body: {} }],
      ["GET", "/api/v1/calendar/google/pending", { cache: "no-store" }],
      ["POST", "/api/v1/calendar/google/confirm", { noKey: true, body: { grantId: GRANT_ID } }],
      ["DELETE", "/api/calendar/google/pending", { noKey: true }]]);
    expect(calls[12]!.init.body).toBeUndefined();
    await checkErrs((r) => httpClient([r]).api.startGoogleConnect(RESOURCE_ID, ikey(2)), [[notFound(), { ...NF, status: 404 }],
      [forbidden(), { ...FB, status: 403 }],
      [conflict({ reason: "idempotency_key_reused" }), { kind: "conflict", reason: "idempotency_key_reused" }]]);
    await checkErrs((r) => httpClient([r]).api.confirmGoogleConnect(GRANT_ID), [[notFound(), { ...NF, status: 404 }],
      [forbidden(), { ...FB, status: 403 }], [conflict({ reason: "conflict" }), { kind: "conflict", status: 409, reason: "conflict" }],
      [conflict({ reason: "grant_changed" }), { kind: "conflict", status: 409, reason: "grant_changed" }]]);
    const empty = httpClient([]);
    await expect(empty.api.startGoogleConnect(RESOURCE_ID, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    await expect(empty.api.disconnectCalendar(CONN_ID, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect(empty.calls).toHaveLength(0);
  });

  it("handles managed connection list/start/pending/confirm/status/cancel/disconnect", async () => {
    const auth = "https://connect.composio.test/link/lk_1", off = { ...mConn, status: "disconnecting", revokeFailed: true };
    const pend = { grantId: GRANT_ID, toolkit: "shopify", shopDomain: mConn.accountDomain, accountLabel: mConn.accountLabel,
      expiresAt: "2026-11-06T12:10:00.000Z", tokensWithAccess: 2 };
    const { api, calls } = httpClient([
      json(200, { items: [mConn] }), json(200, { items: [{ ...mConn, status: "paused" }] }),
      json(200, { items: [{ ...mConn, composioAccountId: "ca_1" }] }), json(200, { authorizeUrl: auth }),
      json(200, { authorizeUrl: "javascript:alert(1)" }), json(200, { authorizeUrl: "http://insecure.test/x" }),
      json(200, { authorizeUrl: auth, attempt: "zca1.x.y" }), json(200, pend), notFound(), forbidden(),
      json(200, { ...pend, shopDomain: "not-a-shop.example.com" }), json(200, mConn), conflict({ reason: "grant_changed" }), notFound(),
      json(200, { connection: "pending" }), json(200, { connection: "error", reason: "expired" }),
      json(200, { connection: "connected" }), json(200, { connection: "done" }),
      json(200, { cancelled: true, revokeFailed: false }), json(200, { cancelled: true, revokeFailed: true }),
      new Response(null, { status: 204 }), notFound(), json(200, { cancelled: "yes" }), json(200, act(off)),
    ]);
    expect(await api.listManagedConnections()).toEqual([mConn]);
    await rej(api.listManagedConnections(), INVALID); await rej(api.listManagedConnections(), INVALID);
    expect(await api.startManagedConnect("shopify", mConn.accountDomain)).toEqual({ authorizeUrl: auth });
    for (let n = 0; n < 3; n++) await rej(api.startManagedConnect("shopify", "a.myshopify.com"), INVALID);
    expect([await api.getPendingManagedConnect(), await api.getPendingManagedConnect()]).toEqual([pend, null]);
    await rej(api.getPendingManagedConnect(), FB); await rej(api.getPendingManagedConnect(), INVALID);
    expect(await api.confirmManagedConnect(GRANT_ID)).toEqual(mConn);
    await rej(api.confirmManagedConnect(GRANT_ID), { kind: "conflict", reason: "grant_changed" });
    await rej(api.confirmManagedConnect(GRANT_ID), NF);
    expect([await api.checkManagedConnectStatus(), await api.checkManagedConnectStatus(), await api.checkManagedConnectStatus()])
      .toEqual([{ connection: "pending" }, { connection: "error", reason: "expired" }, { connection: "connected" }]);
    await rej(api.checkManagedConnectStatus(), INVALID);
    expect([await api.cancelManagedConnect(), await api.cancelManagedConnect(), await api.cancelManagedConnect(),
      await api.cancelManagedConnect()]).toEqual([{ cancelled: true, revokeFailed: false }, { cancelled: true, revokeFailed: true },
      { cancelled: false, revokeFailed: false }, { cancelled: false, revokeFailed: false }]);
    await rej(api.cancelManagedConnect(), INVALID);
    expect(await api.disconnectManagedConnection(CONN_ID, ikey(1))).toEqual(off);
    expectCalls([0, 3, 7, 11, 14, 18, 23].map((i) => calls[i]!), [
      ["GET", "/api/v1/connections", { cache: "no-store" }],
      ["POST", "/api/connections/shopify/connect", { noKey: true, body: { shopDomain: mConn.accountDomain } }],
      ["GET", "/api/connections/pending"], ["POST", "/api/connections/confirm", { noKey: true, body: { grantId: GRANT_ID } }],
      ["GET", "/api/connections/callback/status"], ["DELETE", "/api/connections/pending"],
      ["POST", `/api/v1/connections/${CONN_ID}/disconnect`, { key: ikey(1).idempotencyKey, body: {} }]]);
    await checkErrs((r) => httpClient([r]).api.startManagedConnect("shopify", "a.myshopify.com"), [
      [notFound(), { ...NF, status: 404 }], [forbidden(), { ...FB, status: 403 }],
      [conflict({ reason: "already_connected" }), { kind: "conflict", reason: "already_connected" }],
      [apiErr(429, "RateLimited"), { kind: "rate_limited", status: 429 }]]);
    await checkErrs((r) => httpClient([r]).api.cancelManagedConnect(), [
      [apiErr(429, "RateLimited"), { kind: "rate_limited", status: 429 }],
      [conflict({ reason: "conflict" }), { kind: "conflict", status: 409 }],
      [apiErr(503, "Internal"), { status: 503 }], [apiErr(502, "Internal"), { status: 502 }]]);
  });
});
