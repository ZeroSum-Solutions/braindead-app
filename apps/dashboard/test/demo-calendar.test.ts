// Demo Google Calendar connections (google-calendar.md G-1, G-2, G-4, G-5).
import { afterEach, describe, expect, it, vi } from "vitest";
import { calendarConnectionListSchema, calendarConnectionSchema, pendingGoogleConnectSchema } from "@zs/contracts";
import { demoErrorBody } from "../src/lib/api/errors";
import { DEMO_CALENDAR_WORKER_MS, DEMO_GOOGLE_ACCOUNT, DEMO_PENDING_GRANT_MS } from "../src/lib/api/demo/calendar";
import { DEMO_RESOURCES } from "../src/lib/api/demo/seed";
import { currentConnection } from "../src/lib/calendar-sync";
import { expectFail, expectFails, failure, makeDemo, mkKeys } from "./fixture-kit";

const NOW = new Date("2026-10-20T13:00:00.000Z");
const [SHOWROOM, REPAIR] = DEMO_RESOURCES.map((r) => r.id) as [string, string];
const FOREIGN = "0b0b0b0b-1c1c-4d2d-8e3e-4f4f4f4f4f4f";
const URL_AT = (base: string) => `${base}/account/connections?calendar=confirm`;
const setup = () => {
  const [api, key] = [makeDemo(NOW), mkKeys("cal")];
  const rows = async () => calendarConnectionListSchema.parse({ items: await api.listCalendarConnections() }).items;
  const pending = () => api.getPendingGoogleConnect();
  const start = (rid: string, opts = key()) => api.startGoogleConnect(rid, opts);
  const disc = (id: string, opts = key()) => api.disconnectCalendar(id, opts);
  const confirm = async () => api.confirmGoogleConnect((await pending())?.grantId ?? "x".repeat(43));
  const connect = async (rid: string, opts = key()) => { await start(rid, opts); return calendarConnectionSchema.parse(await confirm()); };
  return { api, key, rows, pending, start, disc, confirm, connect };
};
afterEach(() => vi.unstubAllGlobals());

describe("demo adapter: Google Calendar connections", () => {
  it("stages grant, confirms, syncs, uses origin, and enforces key reuse", async () => {
    const { api, rows, pending, start, confirm } = setup();
    expect([await rows(), await pending(), await start(SHOWROOM), await rows()])
      .toEqual([[], null, { authorizeUrl: URL_AT("http://127.0.0.1") }, []]);
    expect(pendingGoogleConnectSchema.parse(await pending())).toEqual({
      grantId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), resourceId: SHOWROOM,
      accountEmail: DEMO_GOOGLE_ACCOUNT, expiresAt: new Date(NOW.getTime() + DEMO_PENDING_GRANT_MS).toISOString() });
    const confirmed = calendarConnectionSchema.parse(await confirm());
    expect([DEMO_PENDING_GRANT_MS, await pending(), await rows()]).toEqual([10 * 60_000, null, [confirmed]]);
    expect(confirmed).toMatchObject({ provider: "google", resourceId: SHOWROOM, calendarId: "primary",
      accountEmail: DEMO_GOOGLE_ACCOUNT, status: "active", lastSyncedAt: null, lastError: null, createdAt: NOW.toISOString() });
    api.advance(DEMO_CALENDAR_WORKER_MS);
    expect([DEMO_GOOGLE_ACCOUNT, (await rows())[0]!.lastSyncedAt])
      .toEqual([expect.stringMatching(/@haldenrowe\.example$/), new Date(NOW.getTime() + DEMO_CALENDAR_WORKER_MS).toISOString()]);
    vi.stubGlobal("location", { origin: "http://127.0.0.1:3217" });
    expect((await setup().start(REPAIR)).authorizeUrl).toBe(URL_AT("http://127.0.0.1:3217"));

    const r = setup(), k = r.key(), conn = await r.connect(SHOWROOM, k);
    expect([await r.connect(SHOWROOM, k), (await r.rows()).length]).toEqual([conn, 1]);
    await expectFail(r.start(REPAIR, k), { kind: "conflict", status: 409, reason: "idempotency_key_reused" });
    await r.disc(conn.id);
    await expectFail(r.start(SHOWROOM, k), { kind: "conflict", reason: "idempotency_key_reused" });
  });

  it("retires older on reconnect (G-4), sorts newest-then-ID, cancels, and expires", async () => {
    const { api, rows, start, confirm, connect } = setup();
    await connect(SHOWROOM);
    api.loseCalendarGrant(SHOWROOM);
    expect((await rows())[0]).toMatchObject({ status: "reauthorize", lastError: "invalid_grant" });
    api.advance(1000);
    await start(SHOWROOM);
    expect((await rows()).map((i) => i.status)).toEqual(["reauthorize"]);
    await confirm();
    const items = await rows();
    expect([items.map((i) => i.status), items.filter((i) => i.status === "active" || i.status === "reauthorize").length,
      currentConnection(items, SHOWROOM)?.id, currentConnection(items, REPAIR)]).toEqual([
      ["active", "disconnecting"], 1, items[0]!.id, null]);

    const o = setup(), older = await o.connect(SHOWROOM);
    o.api.advance(1000);
    const newer = await o.connect(REPAIR), s = setup(), [a, b] = [await s.connect(REPAIR), await s.connect(SHOWROOM)];
    expect([(await o.rows()).map((i) => i.id), a.createdAt, (await s.rows()).map((i) => i.id)])
      .toEqual([[newer.id, older.id], b.createdAt, [a.id, b.id].sort()]);

    const e = setup();
    await e.start(SHOWROOM);
    await e.api.discardGoogleConnect();
    expect([await e.pending(), await e.rows()]).toEqual([null, []]);
    await expectFail(e.confirm(), { kind: "not_found", status: 404 });
    await expect(e.api.discardGoogleConnect()).resolves.toBeUndefined();
    await e.start(SHOWROOM);
    e.api.advance(DEMO_PENDING_GRANT_MS - 1);
    expect(await e.pending()).toMatchObject({ resourceId: SHOWROOM });
    e.api.advance(1);
    expect([await e.pending(), await e.rows()]).toEqual([null, []]);
    await expectFail(e.confirm(), { kind: "not_found", status: 404 });
    await e.start(SHOWROOM);
    e.api.expirePendingGrant();
    expect(await e.pending()).toBeNull();
  });

  it("handles replaced/retired grants, staff 403, validation order, and disconnect (G-5)", async () => {
    const rep = setup();
    await rep.start(SHOWROOM);
    const shown = (await rep.pending())!;
    await rep.start(REPAIR);
    await expectFail(rep.api.confirmGoogleConnect(shown.grantId), { kind: "conflict", status: 409, reason: "grant_changed" });
    const cur = (await rep.pending())!;
    expect([await rep.rows(), cur.resourceId, cur.grantId === shown.grantId]).toEqual([[], REPAIR, false]);
    expect(await rep.api.confirmGoogleConnect(cur.grantId)).toMatchObject({ resourceId: REPAIR });
    expect((await rep.rows()).map((i) => i.resourceId)).toEqual([REPAIR]);

    const ret = setup(), rk = ret.key(), rc = await ret.connect(SHOWROOM, rk);
    await ret.start(SHOWROOM, rk);
    await ret.disc(rc.id);
    await expectFail(ret.confirm(), { kind: "conflict", status: 409, reason: "conflict" });
    expect([await ret.pending(), (await ret.rows()).map((i) => i.status)]).toEqual([null, ["disconnecting"]]);

    const st = setup(), sc = await st.connect(SHOWROOM);
    await st.start(REPAIR);
    const { grantId } = (await st.pending())!;
    st.api.actAs("staff");
    for (const p of [st.start(REPAIR), st.pending(), st.api.confirmGoogleConnect(grantId), st.disc(sc.id)]) {
      const err = await failure(p);
      expect(err).toMatchObject({ kind: "forbidden", status: 403, code: "Forbidden" });
      expect(err!.details).toEqual(demoErrorBody("Forbidden").error.details);
    }
    expect(await st.rows()).toEqual([sc]);
    st.api.actAs("owner");
    expect(await st.pending()).toBeNull();
    await expectFails([[st.start("not-a-uuid"), { kind: "validation", status: 400 }],
      [st.start(FOREIGN), { kind: "forbidden", status: 403 }]]);
    st.api.setGoogleCalendarConfigured(false);
    await expectFail(st.start("not-a-uuid"), { kind: "not_found", status: 404 });
    st.api.setGoogleCalendarConfigured(true);
    await expect(st.start(SHOWROOM, { idempotencyKey: "" })).rejects.toBeInstanceOf(TypeError);
    expect([await st.rows(), await st.pending()]).toEqual([[sc], null]);

    const { api, key, rows, disc, connect } = setup(), conn = await connect(SHOWROOM), dk = key();
    const res = calendarConnectionSchema.parse(await disc(conn.id, dk));
    expect(res).toMatchObject({ id: conn.id, status: "disconnecting" });
    expect(await disc(conn.id, dk)).toEqual(res);
    api.advance(DEMO_CALENDAR_WORKER_MS - 1);
    expect((await rows())[0]!.status).toBe("disconnecting");
    api.advance(1);
    expect([(await rows())[0]!.status, currentConnection(await rows(), SHOWROOM)]).toEqual(["disconnected", null]);
    expect(await disc(conn.id)).toMatchObject({ status: "disconnected" });
    expect(api.writeLog().filter((w) => w.operation === "calendar.google.disconnect").map((w) => w.outcome))
      .toEqual(["applied", "replayed", "applied"]);
    await connect(REPAIR);
    api.loseCalendarGrant(REPAIR);
    expect(await disc((await rows()).find((i) => i.resourceId === REPAIR)!.id)).toMatchObject({ status: "disconnecting" });
    await expectFails([[disc(FOREIGN), { kind: "not_found", status: 404 }], [disc("../connect"), { kind: "validation", status: 400 }]]);
  });
});
