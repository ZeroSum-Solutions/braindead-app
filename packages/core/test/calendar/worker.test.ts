// G-6..G-10: the calendar worker against local Postgres with an in-memory Google stub.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { asService } from "@zs/db";
import {
  channelToken, generateSealKeyPair, GoogleRequestFailed, lockBookingResource, parseSealPrivateKey,
  type CalendarWorkerConfig, type CalendarWorkerReport, type GoogleEvent, type NewGoogleEvent,
} from "../../src/index.js";
import { bookingCmd, callCreateBooking, seedExternal } from "../booking/harness.js";
import {
  CHANNEL_SECRET, CHANNEL_TTL_MS, createCalendarHarness, manualClock, START, stubGoogle, WEBHOOK_URL,
  type CalendarHarness, type ManualClock, type Resource, type StubGoogle,
} from "./worker-stub.js";

const MIN = 60_000, DAY = 24 * 60 * MIN;
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let h: CalendarHarness;
beforeAll(async () => { h = await createCalendarHarness(); });
afterAll(async () => { await h?.close(); });
beforeEach(async () => { await h.retireAll(); });

const ts = (d: number, hr: number, m = 0) =>
  `2026-10-${String(d).padStart(2, "0")}T${String(hr).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000Z`;
const iso = (v: Date | number) => new Date(v).toISOString();
const timed = (id: string, s: string, e: string, x: Partial<GoogleEvent> = {}): GoogleEvent =>
  ({ id, status: "confirmed", start: { dateTime: s }, end: { dateTime: e }, ...x });
const spans = (bs: Array<{ external_id: string | null; starts_at: Date; ends_at: Date }>) =>
  bs.map((b) => [b.external_id, iso(b.starts_at), iso(b.ends_at)]);
type World = { clock: ManualClock; google: StubGoogle; resource: Resource; token: string; connectionId: string };
async function world(opts: { pageSize?: number; delayMs?: number; timeZone?: string } = {}, retire = false): Promise<World> {
  if (retire) await h.retireAll();
  const clock = manualClock(), google = stubGoogle(clock, opts), tid = await h.tenant();
  const resource = await h.resource(tid, opts.timeZone), token = google.account();
  return { clock, google, resource, token, connectionId: await h.connection(resource, token, START) };
}
const putB = (w: World, id = "busy", s = ts(21, 10), e = ts(21, 11), x: Partial<GoogleEvent> = {}) =>
  w.google.put(w.token, timed(id, s, e, x));
const putDays = (w: World, p: string, n: number, tok = w.token) => {
  for (let i = 0; i < n; i++) w.google.put(tok, timed(`${p}${i}`, ts(21 + i, 10), ts(21 + i, 10, 30)));
};
const setSyncAt = (tid: string, cid: string, at: number) => h.service((tx) =>
  tx.query("UPDATE calendar_connections SET next_sync_at=$3 WHERE tenant_id=$1 AND id=$2", [tid, cid, new Date(at)]));
const row = (w: World, id = w.connectionId) => h.connectionRow(w.resource.tenantId, id);
const blks = (w: World, id?: string) => h.blocks(w.resource.tenantId, id);
const push = (w: World, bid: string) => h.push(w.resource.tenantId, bid);
const wk = (w: World, cfg: Partial<CalendarWorkerConfig> = {}, rep?: CalendarWorkerReport[]) =>
  h.worker(w.google, w.clock, cfg, rep);
const step = async (w: World, ms: number, worker = wk(w), dlMs?: number) => {
  w.clock.advance(ms);
  return worker.runOnce(dlMs === undefined ? undefined : { deadline: new Date(w.clock.now().getTime() + dlMs) });
};
const parked = (ms?: number) => {
  let reach!: (s: AbortSignal) => void;
  const sig = new Promise<AbortSignal>((r) => { reach = r; });
  const hook = (...args: unknown[]) => {
    const s = (args.at(-1) as { signal?: AbortSignal } | undefined)?.signal;
    if (!s) throw new Error("no abort signal"); reach(s);
    return new Promise<void>((r) => { if (ms !== undefined) setTimeout(r, ms); });
  };
  return { sig, hook };
};
async function endsAt<T>(clock: ManualClock, start: () => Promise<T>, waitSig: Promise<AbortSignal>, left: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); onTestFinished(() => { vi.useRealTimers(); });
  try {
    const pend = start(); pend.catch(() => undefined);
    const sig = await Promise.race([waitSig, pend.then(() => { throw new Error("ended early"); })]);
    await vi.advanceTimersByTimeAsync(left - 1); expect(sig.aborted).toBe(false);
    clock.advance(left); await vi.advanceTimersByTimeAsync(1); expect(sig.aborted).toBe(true);
    return await pend;
  } finally { vi.useRealTimers(); }
}

describe("sync (G-6, G-7)", () => {
  it("full, paged, incremental, 410 replace, fullSyncInterval, shared calendar and maxPages", async () => {
    const w = await world({ timeZone: "America/New_York" });
    putB(w, "busy1"); putB(w, "free1", ts(21, 12), ts(21, 13), { transparency: "transparent" });
    w.google.put(w.token, { id: "allday1", start: { date: "2026-10-23" }, end: { date: "2026-10-24" } });
    putB(w, "bday", ts(22, 0), ts(22, 1), { eventType: "birthday" });
    expect(await wk(w).runOnce()).toMatchObject({ synced: 1, syncFailed: 0, reauthorized: 0 });
    const bs = await blks(w), r = await row(w);
    expect([spans(bs), bs.every((b) => b.source === "google" && b.connection_id === w.connectionId && b.resource_id === w.resource.id)])
      .toEqual([[["busy1", ts(21, 10), ts(21, 11)], ["allday1", ts(23, 4), ts(24, 4)]], true]);
    expect(r).toMatchObject({ status: "active", sync_token: "sync-4", lease_until: null, last_error: null });
    expect([r.last_full_sync_at.getTime(), r.last_synced_at.getTime(), r.next_sync_at.getTime()]).toEqual([START, START, START + 15 * MIN]);
    const q0 = w.google.of("listEvents")[0]![1] as { timeMin: string; timeMax: string; syncToken?: string };
    expect([q0.timeMin, q0.timeMax, q0.syncToken]).toEqual([iso(START - DAY), iso(START + 400 * DAY), undefined]);
    expect(w.google.calls.every((e) => (e.args.at(-1) as { signal?: AbortSignal })?.signal instanceof AbortSignal)).toBe(true);
    expect((await wk(w).runOnce()).synced).toBe(0);

    const pw = await world({ pageSize: 2 }, true); putDays(pw, "p", 5); await wk(pw).runOnce();
    expect([pw.google.count("listEvents"), (await blks(pw)).length, (await row(pw)).sync_token]).toEqual([3, 5, "sync-5"]);

    const iw = await world({}, true), iWk = wk(iw);
    for (const [id, hr] of [["move", 10], ["cancel", 12], ["free", 14], ["keep", 16]] as const) putB(iw, id, ts(21, hr), ts(21, hr + 1));
    await iWk.runOnce(); const keptId = (await blks(iw)).find((b) => b.external_id === "keep")!.id;
    putB(iw, "move", ts(22, 10), ts(22, 11, 30)); iw.google.cancel(iw.token, "cancel");
    putB(iw, "free", ts(21, 14), ts(21, 15), { transparency: "transparent" }); putB(iw, "new", ts(23, 8), ts(23, 9));
    putB(iw, "declined", ts(23, 10), ts(23, 11), { attendees: [{ self: true, responseStatus: "declined" }] });
    iw.google.reset(); expect((await step(iw, 15 * MIN, iWk)).synced).toBe(1);
    const iGot = await blks(iw), iRow = await row(iw);
    expect([iw.google.of("listEvents").map((a) => (a[1] as { syncToken?: string }).syncToken), spans(iGot),
      iGot.find((b) => b.external_id === "keep")!.id, iRow.sync_token, iRow.last_full_sync_at.getTime(), iRow.last_synced_at.getTime()])
      .toEqual([["sync-4"], [["keep", ts(21, 16), ts(21, 17)], ["move", ts(22, 10), ts(22, 11, 30)], ["new", ts(23, 8), ts(23, 9)]],
        keptId, "sync-9", START, START + 15 * MIN]);

    const gw = await world({}, true), gWk = wk(gw, { fullSyncIntervalMs: DAY });
    putB(gw, "old"); putB(gw, "stay", ts(21, 12), ts(21, 13)); await gWk.runOnce();
    await seedExternal(h.service, gw.resource, ts(25, 10), ts(25, 11), new Date(START), "manual");
    gw.google.forget(gw.token, "old"); putB(gw, "fresh", ts(24, 10), ts(24, 11)); gw.google.expireSyncTokens(gw.token); gw.google.reset();
    expect((await step(gw, 15 * MIN, gWk)).synced).toBe(1);
    const gqs = gw.google.of("listEvents").map((a) => a[1] as { syncToken?: string; timeMin?: string });
    expect([gqs.map((q) => [q.syncToken, q.timeMin]), gw.google.count("refreshAccessToken"),
      spans(await blks(gw, gw.connectionId)), (await blks(gw)).filter((b) => b.source === "manual").length])
      .toEqual([[["sync-2", undefined], [undefined, iso(START + 15 * MIN - DAY)]], 1,
        [["stay", ts(21, 12), ts(21, 13)], ["fresh", ts(24, 10), ts(24, 11)]], 1]);
    expect(await row(gw)).toMatchObject({ sync_token: "sync-3", last_full_sync_at: new Date(START + 15 * MIN) });
    gw.google.reset(); await step(gw, DAY, gWk);
    expect((gw.google.of("listEvents")[0]![1] as { syncToken?: string }).syncToken).toBeUndefined();

    const sw = await world({}, true);
    putB(sw, "ours", ts(21, 10), ts(21, 11),
      { extendedProperties: { private: { zs_booking: randomUUID(), zs_tenant: sw.resource.tenantId, zs_resource: sw.resource.id } } });
    const bid = await h.booking(sw.resource, ts(22, 10)), r2 = await h.resource(sw.resource.tenantId);
    const c2 = await h.connection(r2, sw.token, START), sWk = wk(sw);
    expect(await sWk.runOnce()).toMatchObject({ synced: 2, pushesQueued: 1, pushed: 1 });
    expect((sw.google.of("insertEvent")[0]![2] as NewGoogleEvent).privateProperties)
      .toEqual({ zs_booking: bid, zs_tenant: sw.resource.tenantId, zs_resource: sw.resource.id });
    expect((await step(sw, 15 * MIN, sWk)).synced).toBe(2);
    const b2 = await blks(sw, c2);
    expect([await blks(sw, sw.connectionId), spans(b2), b2.every((b) => b.resource_id === r2.id)])
      .toEqual([[], [["ours", ts(21, 10), ts(21, 11)], [bid.replaceAll("-", ""), ts(22, 10), ts(22, 10, 30)]], true]);

    const put = (id: string, d: string) => putB(cw, id, `${d}T10:00:00Z`, `${d}T11:00:00Z`), cw = await world({ pageSize: 2 }, true);
    for (const [id, d] of [["far1", "2027-03-01"], ["near1", "2026-10-25"], ["gone", "2026-10-26"],
      ["far2", "2027-04-01"], ["fargone", "2027-05-01"]] as const) put(id, d);
    await wk(cw).runOnce(); const near1 = (await blks(cw)).find((b) => b.external_id === "near1")!.id;
    cw.google.forget(cw.token, "gone"); cw.google.forget(cw.token, "fargone");
    for (const [id, d] of [["far2", "2027-04-02"], ["far3", "2027-06-01"], ["near2", "2026-11-05"]] as const) put(id, d);
    cw.google.expireSyncTokens(cw.token); cw.google.reset();
    const rep: CalendarWorkerReport[] = [], capped = wk(cw, { maxPages: 2 }, rep), at = START + 15 * MIN;
    expect((await step(cw, 15 * MIN, capped)).synced).toBe(1);
    expect(cw.google.of("listEvents").map((a) => {
      const q = a[1] as { syncToken?: string; timeMin?: string; timeMax?: string; pageToken?: string };
      return [q.syncToken, q.timeMin, q.timeMax, q.pageToken];
    })).toEqual([["sync-5", undefined, undefined, undefined], [undefined, iso(at - DAY), iso(at + 400 * DAY), undefined],
      [undefined, iso(at - DAY), iso(at + 400 * DAY), "page-2"], [undefined, iso(at - DAY), iso(at + 30 * DAY), undefined]]);
    const got = await blks(cw);
    expect([got.map((b) => b.external_id), got.find((b) => b.external_id === "near1")!.id])
      .toEqual([["near1", "near2", "far1", "far2", "fargone", "far3"], near1]);
    expect(await row(cw)).toMatchObject({ sync_token: null, last_error: "too_many_events",
      lease_until: null, last_full_sync_at: new Date(START) });
    expect(rep).toContainEqual({ kind: "synced", tenantId: cw.resource.tenantId,
      connectionId: cw.connectionId, mode: "full", events: 4, complete: false });
    cw.google.reset(); await step(cw, 15 * MIN, capped);
    const nq = cw.google.of("listEvents")[0]![1] as { syncToken?: string; timeMax?: string };
    expect([nq.timeMax, nq.syncToken]).toEqual([iso(at + 15 * MIN + 400 * DAY), undefined]);

    const nw = await world({ pageSize: 1 }, true); putB(nw, "stale"); await wk(nw).runOnce();
    nw.google.forget(nw.token, "stale"); putDays(nw, "x", 3); nw.google.expireSyncTokens(nw.token); nw.google.reset();
    expect([(await step(nw, 15 * MIN, wk(nw, { maxPages: 2 }))).synced, nw.google.count("listEvents"),
      (await blks(nw)).map((b) => b.external_id)]).toEqual([1, 5, ["stale", "x0", "x1"]]);
    expect(await row(nw)).toMatchObject({ sync_token: null, last_error: "too_many_events" });
  });

  it("blocks stop bookings, apply waits on B-21 advisory lock, and handles auth/seal/retry/disconnect", async () => {
    const w = await world(); putB(w); await wk(w).runOnce();
    const actor = randomUUID(), book = (t: string) =>
      callCreateBooking(h.database.db, actor, bookingCmd(w.resource.tenantId, w.resource.id, t), iso(w.clock.now()));
    for (const s of [ts(21, 10, 30), ts(21, 10)]) await expect(book(s)).rejects.toMatchObject({ details: { reason: "slot_unavailable" } });
    await expect(book(ts(21, 11))).resolves.toMatchObject({ result: { startsAt: ts(21, 11) } });

    const lv = await world({}, true); putB(lv);
    let release!: () => void, locked!: () => void, done = false, waiting = 0;
    const gate = new Promise<void>((r) => { release = r; }), holding = new Promise<void>((r) => { locked = r; });
    const holder = asService(h.database.servicePool, async (tx) => {
      await lockBookingResource(tx, lv.resource.tenantId, lv.resource.id); locked(); await gate;
    });
    await holding; onTestFinished(() => release());
    const run = wk(lv).runOnce().finally(() => { done = true; });
    while (!waiting && !done) {
      const q = "SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted " +
        "AND database=(SELECT oid FROM pg_database WHERE datname=current_database())";
      waiting = Number((await h.database.pool.query<{ n: string }>(q)).rows[0]!.n);
      if (!waiting && !done) await new Promise((r) => setTimeout(r, 20));
    }
    expect([waiting, done, await blks(lv)]).toEqual([1, false, []]);
    release(); await holder; expect([(await run).synced, (await blks(lv)).length]).toEqual([1, 1]);

    const aw = await world({}, true), rep: CalendarWorkerReport[] = [], aWk = wk(aw, {}, rep);
    putB(aw); await aWk.runOnce(); aw.google.revokeGrant(aw.token);
    expect(await step(aw, 15 * MIN, aWk)).toMatchObject({ synced: 0, reauthorized: 1 });
    expect(await row(aw)).toMatchObject({ status: "reauthorize", last_error: "invalid_grant", lease_until: null });
    expect([await blks(aw), JSON.stringify(rep).includes(aw.token)]).toEqual([[expect.any(Object)], false]);
    expect(rep).toContainEqual({ kind: "reauthorize", tenantId: aw.resource.tenantId,
      connectionId: aw.connectionId, code: "invalid_grant" });
    aw.google.reset(); await step(aw, 60 * MIN, aWk); expect(aw.google.calls).toEqual([]);

    const uw = await world({}, true);
    const bad = await h.connection(await h.resource(uw.resource.tenantId), uw.google.account(), START, { sealFor: randomUUID() });
    expect([await wk(uw).runOnce(), uw.google.count("refreshAccessToken")])
      .toEqual([expect.objectContaining({ synced: 1, reauthorized: 1 }), 1]);
    expect(await row(uw, bad)).toMatchObject({ status: "reauthorize", last_error: "token_unreadable" });

    const rw = await world({}, true), rWk = wk(rw); putB(rw);
    rw.google.fail("listEvents", new GoogleRequestFailed("google_503_backendError", true, 503));
    expect(await rWk.runOnce()).toMatchObject({ synced: 0, syncFailed: 1 });
    expect(await row(rw)).toMatchObject({ status: "active", last_error: "google_503_backendError",
      lease_until: null, next_sync_at: new Date(START + MIN) });
    await step(rw, MIN, rWk); expect(await blks(rw)).toHaveLength(1);
    rw.google.fail("refreshAccessToken", new GoogleRequestFailed("google_network", true));
    expect((await step(rw, 15 * MIN, rWk)).syncFailed).toBe(1);
    expect(await row(rw)).toMatchObject({ last_error: "google_network", next_sync_at: new Date(START + 31 * MIN) });
    rw.clock.advance(15 * MIN); const hang = parked(); rw.google.fail("listEvents", hang.hook);
    expect((await endsAt(rw.clock, () => wk(rw, { requestTimeoutMs: 50, leaseMs: 1000 }).runOnce(), hang.sig, 50)).syncFailed).toBe(1);
    expect((await row(rw)).last_error).toBe("google_timeout");

    const dw = await world({}, true); putB(dw);
    dw.google.fail("listEvents", async () => { await h.disconnect(dw.resource.tenantId, dw.connectionId, new Date(START)); });
    expect([(await wk(dw).runOnce()).synced, await blks(dw)]).toEqual([0, []]);
    expect(await row(dw)).toMatchObject({ status: "disconnecting", lease_until: null });
    expect((await wk(dw).runOnce()).disconnected).toBe(1);
  });
});

describe("disconnect cleanup (G-9)", () => {
  async function connected() {
    const w = await world(), worker = wk(w, { webhookUrl: WEBHOOK_URL }); putB(w); await worker.runOnce();
    const r = await row(w); expect(await blks(w)).toHaveLength(1);
    return { w, worker, channelId: r.channel_id as string, channelResource: r.channel_resource_id as string };
  }
  it("stops channel, revokes grant, removes blocks, fails pending push, clears token and stays idle", async () => {
    const { w, worker, channelId, channelResource } = await connected(), bid = await h.booking(w.resource, ts(23, 10));
    await h.service((tx) => tx.query("INSERT INTO calendar_pushes (tenant_id,connection_id,booking_id,next_attempt_at,created_at," +
      "updated_at) VALUES ($1,$2,$3,$4,$4,$4)", [w.resource.tenantId, w.connectionId, bid, new Date(START + DAY)]));
    await h.disconnect(w.resource.tenantId, w.connectionId, w.clock.now()); w.google.reset();
    expect(await worker.runOnce()).toMatchObject({ disconnected: 1, channelsStopped: 1 });
    expect([w.google.of("stopChannel").map((a) => a[1]), w.google.of("revoke").map((a) => a[0]),
      w.google.isRevoked(w.token), await blks(w)]).toEqual([[{ channelId, resourceId: channelResource }], [w.token], true, []]);
    expect(await row(w)).toMatchObject({ status: "disconnected", refresh_token_sealed: null, sync_token: null,
      channel_id: null, channel_resource_id: null, channel_expires_at: null, lease_until: null });
    expect(await push(w, bid)).toMatchObject({ status: "failed", last_error: "disconnected" });
    w.google.reset(); await step(w, DAY, worker); expect(w.google.calls).toEqual([]);
  });
  it.each(["network", "refused", "wrongKey", "revoked"] as const)("disconnect mode: %s", async (mode) => {
    const { w, worker } = await connected();
    if (mode === "revoked") w.google.revokeGrant(w.token);
    await h.disconnect(w.resource.tenantId, w.connectionId, w.clock.now()); w.google.reset();
    if (mode === "revoked") { expect([(await worker.runOnce()).disconnected, await blks(w)]).toEqual([1, []]); return; }
    if (mode === "network") {
      w.google.fail("stopChannel", new GoogleRequestFailed("google_503", true, 503));
      w.google.fail("revoke", new GoogleRequestFailed("google_network", true));
    } else if (mode === "refused") w.google.fail("revoke", new GoogleRequestFailed("google_403", false, 403));
    const run = mode === "wrongKey"
      ? wk(w, { webhookUrl: WEBHOOK_URL, privateKey: parseSealPrivateKey(generateSealKeyPair().privateKey) }) : worker;
    const err = mode === "network" ? "google_network" : mode === "refused" ? "google_403" : "token_unreadable";
    expect(await run.runOnce()).toMatchObject({ disconnected: 0, disconnectRetries: 1 });
    if (mode === "wrongKey") expect(w.google.calls).toEqual([]);
    if (mode !== "network") expect(w.google.isRevoked(w.token)).toBe(false);
    const mid = await row(w);
    expect(mid).toMatchObject({ status: "disconnecting", last_error: err });
    expect([mid.refresh_token_sealed !== null, (await blks(w)).length, (await worker.runOnce()).disconnected]).toEqual([true, 1, 0]);
    expect([(await step(w, MIN, worker)).disconnected, w.google.isRevoked(w.token), await blks(w)]).toEqual([1, true, []]);
    expect(await row(w)).toMatchObject({ status: "disconnected", refresh_token_sealed: null });
  });
  it("keeps shared grants and revokes unshared ones", async () => {
    const { w, worker } = await connected(), email = (await row(w)).account_email as string;
    await h.disconnect(w.resource.tenantId, w.connectionId, w.clock.now());
    const rep = await h.connection(w.resource, w.google.account(), START, { email: email.toUpperCase() }); w.google.reset();
    expect([(await worker.runOnce()).disconnected, w.google.count("revoke"), w.google.isRevoked(w.token), (await row(w, rep)).status])
      .toEqual([1, 0, false, "active"]);
    for (const [same, le, re, sealFor] of [
      [false, "SHARED@haldenrowe.example", "shared@haldenrowe.example"], [true, null, "next@haldenrowe.example"],
      [true, "prior@haldenrowe.example", null], [false, "sh2@haldenrowe.example", "sh2@haldenrowe.example", randomUUID()],
    ] as const) {
      const r1 = await h.resource(await h.tenant()), r2 = same ? r1 : await h.resource(await h.tenant());
      await h.connection(r2, w.google.account(), START, { email: re });
      const id = await h.connection(r1, w.google.account(), START, { email: le, status: "disconnecting", ...(sealFor ? { sealFor } : {}) });
      w.google.reset(); expect([(await worker.runOnce()).disconnected, w.google.count("revoke")]).toEqual([1, 0]);
      expect(await h.connectionRow(r1.tenantId, id)).toMatchObject({ status: "disconnected", refresh_token_sealed: null });
    }
    const d = await connected(), rTok = d.w.google.account();
    await h.disconnect(d.w.resource.tenantId, d.w.connectionId, d.w.clock.now());
    await h.connection(d.w.resource, rTok, START); d.w.google.reset();
    expect([(await d.worker.runOnce()).disconnected, d.w.google.of("revoke").map((a) => a[0]),
      d.w.google.isRevoked(d.w.token), d.w.google.isRevoked(rTok)]).toEqual([1, [d.w.token], true, false]);
    await h.connection(await h.resource(await h.tenant()), d.w.google.account(), START,
      { email: "stale@haldenrowe.example", status: "reauthorize" });
    const sTok = d.w.google.account();
    await h.connection(await h.resource(await h.tenant()), sTok, START, { email: "stale@haldenrowe.example", status: "disconnecting" });
    d.w.google.reset(); expect([(await d.worker.runOnce()).disconnected, d.w.google.of("revoke").map((a) => a[0])]).toEqual([1, [sTok]]);
  });
});

describe("channels, outbound pushes, deadlines, tenancy and concurrency (G-8, G-10, G-11)", () => {
  it("opens/renews channels, processes/prunes notifications, pushes/retries/cancels bookings", async () => {
    const w = await world();
    expect([await wk(w).runOnce(), w.google.count("watch")]).toEqual([expect.objectContaining({ synced: 1, channelsOpened: 0 }), 0]);
    const worker = wk(w, { webhookUrl: WEBHOOK_URL });
    w.google.fail("watch", new GoogleRequestFailed("google_400_push_webhookNotVerified", false, 400));
    expect(await step(w, 15 * MIN, worker)).toMatchObject({ synced: 1, channelsOpened: 0, channelFailures: 1 });
    expect([(await row(w)).channel_id, await step(w, 15 * MIN, worker)])
      .toEqual([null, expect.objectContaining({ synced: 1, channelsOpened: 1 })]);
    const watched = w.google.of("watch").at(-1)![1] as { channelId: string; address: string; token: string; calendarId: string };
    expect(watched).toMatchObject({ address: WEBHOOK_URL, calendarId: "primary", token: channelToken(CHANNEL_SECRET, watched.channelId) });
    const r0 = await row(w), first = { id: r0.channel_id as string, resource: r0.channel_resource_id as string };
    const expAt = w.clock.now().getTime() + CHANNEL_TTL_MS;
    expect([r0.channel_expires_at.getTime(), (await step(w, 15 * MIN, worker)).channelsOpened]).toEqual([expAt, 0]);
    const t0 = w.clock.now().getTime(); await h.notify(first.id, 1, "sync", t0);
    expect(await step(w, MIN, worker)).toMatchObject({ notifications: 1, markedDue: 0, synced: 0 });
    putB(w, "busy", ts(21, 10), ts(21, 12)); await h.notify(first.id, 2, "exists", t0 + MIN);
    expect(await step(w, MIN, worker)).toMatchObject({ notifications: 1, markedDue: 1, synced: 1 });
    expect([spans(await blks(w)), (await h.rows("SELECT processed_at FROM calendar_push_notifications WHERE channel_id=$1 " +
      "ORDER BY message_number", [first.id])).map((e) => e.processed_at?.getTime())])
      .toEqual([[["busy", ts(21, 10), ts(21, 12)]], [t0 + MIN, t0 + 2 * MIN]]);
    w.clock.set(START + 30 * MIN + CHANNEL_TTL_MS - DAY + MIN); w.google.reset();
    expect(await worker.runOnce()).toMatchObject({ channelsOpened: 1, channelsStopped: 1 });
    const r1 = await row(w);
    expect([r1.channel_id !== first.id, w.google.of("stopChannel").map((a) => a[1]),
      w.google.channels.get(first.id)!.stopped, w.google.channels.get(r1.channel_id)!.stopped,
      await h.rows("SELECT 1 FROM calendar_push_notifications WHERE channel_id=$1", [first.id])])
      .toEqual([true, [{ channelId: first.id, resourceId: first.resource }], true, false, []]);

    const pw = await world({}, true), tid = pw.resource.tenantId, pWk = wk(pw, { pushMaxAttempts: 3 });
    const future = await h.booking(pw.resource, ts(22, 10), 45), ended = await h.booking(pw.resource, ts(19, 10));
    const uncon = await h.booking(await h.resource(tid), ts(22, 10));
    expect(await pWk.runOnce()).toMatchObject({ pushesQueued: 1, pushed: 1 });
    expect(pw.google.of("insertEvent")[0]!.slice(1, 3)).toEqual(["primary", {
      id: future.replaceAll("-", ""), summary: "Booked", start: ts(22, 10), end: ts(22, 10, 45),
      privateProperties: { zs_booking: future, zs_tenant: tid, zs_resource: pw.resource.id } } satisfies NewGoogleEvent]);
    expect(await push(pw, future)).toMatchObject({ status: "pushed", attempts: 1, last_error: null,
      lease_until: null, pushed_at: new Date(START) });
    expect([await push(pw, ended), await push(pw, uncon), await step(pw, 15 * MIN, pWk), pw.google.count("insertEvent")])
      .toEqual([undefined, undefined, expect.objectContaining({ pushesQueued: 0, pushed: 0 }), 1]);
    const vw = await world({}, true), bid = await h.booking(vw.resource, ts(22, 10));
    putB(vw, bid.replaceAll("-", ""), ts(22, 10), ts(22, 10, 30), { extendedProperties: { private: { zs_booking: bid } } });
    expect([(await wk(vw, { eventTitle: "Held" }).runOnce()).pushed,
      (vw.google.of("insertEvent")[0]![2] as NewGoogleEvent).summary, (await push(vw, bid)).status]).toEqual([1, "Held", "pushed"]);

    const rw = await world({}, true), rwWk = wk(rw, { pushMaxAttempts: 3 }), rt = await h.booking(rw.resource, ts(22, 10));
    rw.google.fail("insertEvent", new GoogleRequestFailed("google_503", true, 503));
    expect(await rwWk.runOnce()).toMatchObject({ pushRetries: 1, pushed: 0 });
    expect(await push(rw, rt)).toMatchObject({ status: "pending", attempts: 1, last_error: "google_503",
      next_attempt_at: new Date(START + MIN) });
    await step(rw, 30_000, rwWk); expect([rw.google.count("insertEvent"), (await step(rw, 30_000, rwWk)).pushed]).toEqual([1, 1]);
    const dm = await h.booking(rw.resource, ts(23, 10));
    rw.google.fail("insertEvent", ...[1, 2, 3].map(() => new GoogleRequestFailed("google_429_rateLimitExceeded", true, 429)));
    for (const wt of [0, MIN, 2 * MIN]) await step(rw, wt, rwWk);
    expect(await push(rw, dm)).toMatchObject({ status: "failed", attempts: 3, last_error: "google_429_rateLimitExceeded",
      pushed_at: null });
    rw.google.reset(); await step(rw, DAY, rwWk); expect(rw.google.count("insertEvent")).toBe(0);
    for (const [d, code, status, max, res, expP] of [
      [24, "google_401_authError", 401, 3, { pushRetries: 1, pushesFailed: 0, reauthorized: 0 }, { status: "pending", attempts: 1 }],
      [25, "google_401_authError", 401, 1, { pushesFailed: 1 }, { status: "failed", attempts: 1 }],
      [26, "google_403_forbidden", 403, 3, { pushesFailed: 1 }, { status: "failed", attempts: 1 }],
    ] as const) {
      const b = await h.booking(rw.resource, ts(d, 10)); rw.google.fail("insertEvent", new GoogleRequestFailed(code, false, status));
      expect(await wk(rw, { pushMaxAttempts: max }).runOnce()).toMatchObject(res);
      expect(await push(rw, b)).toMatchObject({ ...expP, last_error: code });
      if (d === 24) expect([(await row(rw)).status, (await step(rw, MIN, rwWk)).pushed]).toEqual(["active", 1]);
    }
    const bw = await world({}, true), batch = [await h.booking(bw.resource, ts(22, 10)), await h.booking(bw.resource, ts(22, 12))];
    bw.google.fail("insertEvent", async () => {
      await h.service((tx) => tx.query("UPDATE calendar_connections SET status='disconnecting' WHERE tenant_id=$1 AND id=$2",
        [bw.resource.tenantId, bw.connectionId]));
    });
    expect(await wk(bw).runOnce()).toMatchObject({ pushesQueued: 2, pushed: 1, lostLeases: 1 });
    const p1 = await Promise.all(batch.map((id) => push(bw, id)));
    expect([bw.google.count("insertEvent"), p1.map((p) => p.status).sort()]).toEqual([1, ["pending", "pushed"]]);
    expect(p1.find((p) => p.status === "pending")).toMatchObject({ pushed_at: null, google_event_id: expect.any(String) });

    const cw = await world({}, true);
    const cxl = (id: string) => h.service((tx) => tx.query(
      "UPDATE bookings SET status='cancelled', cancelled_at=$3 WHERE tenant_id=$1 AND id=$2", [cw.resource.tenantId, id, new Date(START)]));
    const pre = await h.booking(cw.resource, ts(22, 10)); await cxl(pre);
    const pair = [await h.booking(cw.resource, ts(22, 12)), await h.booking(cw.resource, ts(22, 14))];
    cw.google.fail("insertEvent", async () => { await cxl(pair[0]!); await cxl(pair[1]!); });
    await wk(cw).runOnce();
    const pairP = () => Promise.all(pair.map((id) => push(cw, id)));
    expect([cw.google.count("insertEvent"), await push(cw, pre), (await pairP()).map((p) => p.status).sort()])
      .toEqual([1, undefined, ["pending", "pushed"]]);
    await step(cw, DAY);
    expect([cw.google.count("insertEvent"), (await pairP()).map((p) => [p.status, p.last_error]).sort()])
      .toEqual([1, [["failed", "booking_cancelled"], ["pushed", null]]]);
  });

  it("enforces run deadlines, tenant isolation (G-11) and concurrent passes without double-writes", async () => {
    const w = await world(), tid = w.resource.tenantId; putB(w);
    const bid = await h.booking(w.resource, ts(22, 10)), ch = randomUUID();
    const lv = await h.connection(await h.resource(tid), w.google.account(), START, { status: "disconnecting" });
    await h.notify(ch, 1, "exists", START); const worker = wk(w);
    expect([Object.values(await worker.runOnce({ deadline: w.clock.now() })).every((n) => n === 0), w.google.calls, await push(w, bid)])
      .toEqual([true, [], undefined]);
    expect([await row(w), await row(w, lv), await h.rows("SELECT processed_at FROM calendar_push_notifications WHERE channel_id=$1", [ch])])
      .toEqual([expect.objectContaining({ status: "active", lease_until: null, last_synced_at: null }),
        expect.objectContaining({ status: "disconnecting", lease_until: null }), [{ processed_at: null }]]);
    expect(await worker.runOnce({ deadline: new Date(START + MIN) }))
      .toMatchObject({ notifications: 1, disconnected: 1, synced: 1, pushed: 1 });

    const m = await world({}, true), m2 = await h.resource(m.resource.tenantId), c2 = await h.connection(m2, m.google.account(), START);
    m.google.fail("listEvents", () => m.clock.advance(2 * MIN)); const mw = wk(m);
    expect(await mw.runOnce({ deadline: new Date(START + MIN) })).toMatchObject({ synced: 1, pushesQueued: 0 });
    const mRs = [await row(m), await row(m, c2)];
    expect([m.google.count("listEvents"), mRs.map((x) => x.lease_until), mRs.filter((x) => x.last_synced_at === null).length,
      (await mw.runOnce()).synced]).toEqual([1, [null, null], 1, 1]);
    const b1 = await h.booking(m.resource, ts(22, 10)), b2 = await h.booking(m2, ts(22, 12));
    m.google.fail("insertEvent", () => m.clock.advance(2 * MIN));
    expect(await step(m, 0, mw, MIN)).toMatchObject({ pushesQueued: 2, pushed: 1 });
    const mp = [await push(m, b1), await push(m, b2)];
    expect([mp.map((p) => p.status).sort(), mp.find((p) => p.status === "pending"), (await mw.runOnce()).pushed])
      .toEqual([["pending", "pushed"], expect.objectContaining({ attempts: 0, lease_until: null, last_error: null }), 1]);

    const pg = await world({ pageSize: 2 }, true), pr2 = await h.resource(pg.resource.tenantId), tok2 = pg.google.account();
    putB(pg, "first"); putDays(pg, "p", 5, tok2); const pc2 = await h.connection(pr2, tok2, START);
    await setSyncAt(pg.resource.tenantId, pg.connectionId, START - MIN);
    const before = await row(pg, pc2), rep: CalendarWorkerReport[] = [], pw = wk(pg, {}, rep);
    pg.google.fail("listEvents", () => {}, () => pg.clock.advance(2 * MIN));
    expect(await pw.runOnce({ deadline: new Date(START + MIN) })).toMatchObject({ synced: 1, deadlineStops: 1, syncFailed: 0 });
    expect(rep).toContainEqual({ kind: "deadline_reached", tenantId: pg.resource.tenantId, connectionId: pc2 });
    expect(await row(pg, pc2)).toMatchObject({ lease_until: null, next_sync_at: before.next_sync_at,
      last_synced_at: null, last_error: null, sync_token: null });
    expect([await step(pg, 0, pw, MIN), (await blks(pg, pc2)).length])
      .toEqual([expect.objectContaining({ synced: 1, deadlineStops: 0 }), 5]);

    const bf = await world({ pageSize: 2 }, true); putDays(bf, "p", 5); bf.google.fail("listEvents", () => bf.clock.advance(2 * MIN));
    expect(await wk(bf).runOnce({ deadline: new Date(START + MIN) })).toMatchObject({ synced: 0, syncFailed: 1, deadlineStops: 0 });
    expect(await row(bf)).toMatchObject({ lease_until: null, last_error: "run_deadline", sync_token: null });
    expect((await row(bf)).next_sync_at.getTime()).toBeGreaterThan(bf.clock.now().getTime());

    for (const [mth, delay, left, cfg, exp] of [
      ["listEvents", 400, 50, { requestTimeoutMs: 400 }, { synced: 0, syncFailed: 1 }],
      ["refreshAccessToken", undefined, 40, { requestTimeoutMs: 400 }, { synced: 0, syncFailed: 1 }],
      ["watch", 3000, 100, { webhookUrl: WEBHOOK_URL }, { synced: 1, channelsOpened: 0, channelFailures: 1 }],
    ] as const) {
      const v = await world({}, true); if (mth === "listEvents") putB(v);
      const pk = parked(delay); v.google.fail(mth, pk.hook);
      expect(await endsAt(v.clock, () => wk(v, cfg).runOnce({ deadline: new Date(START + left) }), pk.sig, left)).toMatchObject(exp);
      if (mth !== "watch") expect(await row(v)).toMatchObject({ lease_until: null, last_error: "run_deadline" });
    }
    const cs = await world({}, true), csw = wk(cs, { webhookUrl: WEBHOOK_URL }); await csw.runOnce();
    cs.clock.set(START + CHANNEL_TTL_MS - DAY + MIN); cs.google.reset();
    const sp = parked(3000); cs.google.fail("stopChannel", sp.hook);
    expect(await endsAt(cs.clock, () => csw.runOnce({ deadline: new Date(cs.clock.now().getTime() + 100) }), sp.sig, 100))
      .toMatchObject({ synced: 1, channelsOpened: 1, channelsStopped: 0 });
    cs.clock.set(START + 2 * CHANNEL_TTL_MS - DAY); cs.google.reset(); cs.google.fail("watch", () => cs.clock.advance(MIN));
    expect([await step(cs, 0, csw, 1000), cs.google.count("stopChannel")])
      .toEqual([expect.objectContaining({ synced: 1, channelsOpened: 1, channelsStopped: 0 }), 0]);
    await h.disconnect(cs.resource.tenantId, cs.connectionId, cs.clock.now());
    cs.google.reset(); cs.google.fail("refreshAccessToken", () => cs.clock.advance(MIN));
    expect([await step(cs, 0, csw, 1000), cs.google.count("stopChannel"), cs.google.count("revoke"),
      (await row(cs)).refresh_token_sealed !== null])
      .toEqual([expect.objectContaining({ disconnected: 0, disconnectRetries: 0, deadlineStops: 1 }), 0, 0, true]);
    cs.google.reset(); cs.google.fail("stopChannel", () => cs.clock.advance(MIN));
    expect([await step(cs, 0, csw, 1000), cs.google.count("revoke"), (await step(cs, 0, csw, MIN)).disconnected])
      .toEqual([expect.objectContaining({ disconnected: 0, channelsStopped: 1, deadlineStops: 1 }), 0, 1]);

    const pd = await world({}, true), pdw = wk(pd); await pdw.runOnce(); const pbid = await h.booking(pd.resource, ts(22, 10));
    pd.google.reset(); pd.google.fail("refreshAccessToken", () => pd.clock.advance(MIN));
    expect([await step(pd, MIN, pdw, 1000), pd.google.count("insertEvent"), await push(pd, pbid), (await step(pd, 0, pdw, MIN)).pushed])
      .toEqual([expect.objectContaining({ pushesQueued: 1, pushed: 0, pushRetries: 0, pushesFailed: 0 }), 0,
        expect.objectContaining({ status: "pending", attempts: 0, lease_until: null, last_error: null }), 1]);

    const a = await world({}, true), tidB = await h.tenant(), resB = await h.resource(tidB), tokB = a.google.account();
    a.google.put(tokB, timed("shared-id", ts(21, 14), ts(21, 15)));
    const connB = await h.connection(resB, tokB, START), aw = wk(a); putB(a, "shared-id");
    expect((await aw.runOnce()).synced).toBe(2); const bBlocks = await h.blocks(tidB);
    expect(spans(bBlocks)).toEqual([["shared-id", ts(21, 14), ts(21, 15)]]);
    await setSyncAt(tidB, connB, START + 365 * DAY);
    a.google.cancel(a.token, "shared-id"); expect([(await step(a, 15 * MIN, aw)).synced, await blks(a)]).toEqual([1, []]);
    a.google.expireSyncTokens(a.token); expect([(await step(a, 15 * MIN, aw)).synced, await h.blocks(tidB)]).toEqual([1, bBlocks]);
    expect((await h.database.db.tenant(a.resource.tenantId, (tx) =>
      tx.query("SELECT 1 FROM booking_external_blocks WHERE tenant_id=$1", [tidB]))).rowCount).toBe(0);

    await h.retireAll(); const clock = manualClock(), google = stubGoogle(clock, { delayMs: 5 }), conns: Resource[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await h.resource(await h.tenant()), tok = google.account();
      google.put(tok, timed(`e${i}`, ts(21, 10), ts(21, 11))); await h.connection(res, tok, START);
      await h.booking(res, ts(22, 10)); await h.booking(res, ts(22, 12)); conns.push(res);
    }
    const one = h.worker(google, clock, { claimLimit: 2, pushLimit: 3 }), two = h.worker(google, clock, { claimLimit: 2, pushLimit: 3 });
    const results = await Promise.all([one.runOnce(), two.runOnce(), one.runOnce(), two.runOnce()]);
    const sum = (k: keyof (typeof results)[number]) => results.reduce((s, r) => s + r[k], 0);
    const ids = google.of("insertEvent").map((x) => (x[2] as NewGoogleEvent).id);
    expect([sum("synced"), sum("pushed"), sum("pushesQueued"), sum("lostLeases"),
      google.count("listEvents"), ids.length, new Set(ids).size]).toEqual([4, 8, 8, 0, 4, 8, 8]);
    for (const r of conns) expect(await h.blocks(r.tenantId)).toHaveLength(1);
  });
});
