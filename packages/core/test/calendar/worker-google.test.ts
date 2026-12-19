// Calendar worker end-to-end over real HTTP client and in-process fake Google.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createGoogleClient, verifyChannelToken, type CalendarWorkerConfig } from "../../src/index.js";
import { createFakeGoogle } from "./fake-google.js";
import { CHANNEL_SECRET, createCalendarHarness, manualClock, START, WEBHOOK_URL, type CalendarHarness } from "./worker-stub.js";

const MIN = 60_000, DAY = 24 * 60 * MIN;
let h: CalendarHarness;
beforeAll(async () => { h = await createCalendarHarness(); });
afterAll(async () => { await h?.close(); });
beforeEach(async () => { await h.retireAll(); });

async function fresh(cfg: Partial<CalendarWorkerConfig> = {}) {
  const clock = manualClock(), google = await createFakeGoogle({ clock });
  return { clock, google, worker: h.worker(createGoogleClient({ config: google.clientConfig() }), clock, cfg) };
}
const put = (cal: ReturnType<Awaited<ReturnType<typeof createFakeGoogle>>["calendar"]>, id: string, s: string, e: string, x = {}) =>
  cal.put({ id, start: { dateTime: s }, end: { dateTime: e }, ...x });

it("syncs, pushes, watches, follows a change and disconnects through the real client", async () => {
  const { clock, google: fake, worker } = await fresh({ webhookUrl: WEBHOOK_URL });
  try {
    const tid = await h.tenant(), res = await h.resource(tid), grant = fake.issueGrant();
    const cid = await h.connection(res, grant.refreshToken, START), cal = fake.calendar("primary");
    put(cal, "meeting01", "2026-10-21T10:00:00Z", "2026-10-21T11:00:00Z");
    put(cal, "focus001", "2026-10-21T12:00:00Z", "2026-10-21T13:00:00Z", { transparency: "transparent" });
    const bid = await h.booking(res, "2026-10-22T10:00:00.000Z");
    expect(await worker.runOnce()).toMatchObject({ synced: 1, syncFailed: 0, channelsOpened: 1, pushed: 1 });
    expect((await h.blocks(tid)).map((b) => b.external_id)).toEqual(["meeting01"]);
    expect(cal.get(bid.replaceAll("-", ""))?.extendedProperties?.private)
      .toEqual({ zs_booking: bid, zs_tenant: tid, zs_resource: res.id });
    expect((await h.push(tid, bid)).status).toBe("pushed");
    const r = await h.connectionRow(tid, cid), ch = fake.channel(r.channel_id as string)!;
    expect([ch.address, verifyChannelToken(CHANNEL_SECRET, ch.id, ch.token ?? undefined), r.sync_token !== null])
      .toEqual([WEBHOOK_URL, true, true]);
    cal.remove("meeting01"); put(cal, "lunch001", "2026-10-23T12:00:00Z", "2026-10-23T13:00:00Z");
    clock.advance(15 * MIN);
    expect([(await worker.runOnce()).synced, fake.requestsTo("list").at(-1)!.query.syncToken,
      (await h.blocks(tid)).map((b) => b.external_id)]).toEqual([1, r.sync_token, ["lunch001"]]);
    fake.expireSyncTokens(); clock.advance(15 * MIN);
    expect([(await worker.runOnce()).synced, (await h.blocks(tid)).map((b) => b.external_id)]).toEqual([1, ["lunch001"]]);
    await h.disconnect(tid, cid, clock.now());
    expect([(await worker.runOnce()).disconnected, fake.channel(ch.id)!.stopped,
      fake.grants().find((g) => g.id === grant.grantId)!.revoked, await h.blocks(tid)]).toEqual([1, true, true, []]);
    expect(await h.connectionRow(tid, cid)).toMatchObject({ status: "disconnected", refresh_token_sealed: null });
  } finally { await fake.close(); }
});

it("two resources on one shared calendar: pushed booking for one blocks the other through the real client", async () => {
  const { clock, google, worker } = await fresh();
  try {
    const tid = await h.tenant(), r1 = await h.resource(tid), r2 = await h.resource(tid);
    const c1 = await h.connection(r1, google.issueGrant().refreshToken, START);
    const c2 = await h.connection(r2, google.issueGrant().refreshToken, START);
    const bid = await h.booking(r1, "2026-10-22T10:00:00.000Z");
    expect(await worker.runOnce()).toMatchObject({ synced: 2, pushed: 1 });
    expect(google.calendar("primary").get(bid.replaceAll("-", ""))?.extendedProperties?.private)
      .toEqual({ zs_booking: bid, zs_tenant: tid, zs_resource: r1.id });
    clock.advance(15 * MIN);
    expect([(await worker.runOnce()).synced, await h.blocks(tid, c1),
      (await h.blocks(tid, c2)).map((b) => [b.external_id, b.resource_id])]).toEqual([2, [], [[bid.replaceAll("-", ""), r2.id]]]);
  } finally { await google.close(); }
});

it("full list capped by maxPages settles the near window from a second list through the real client", async () => {
  const { google, worker } = await fresh({ maxPages: 2 });
  try {
    google.setPageSize(1);
    const tid = await h.tenant(), res = await h.resource(tid);
    const cid = await h.connection(res, google.issueGrant().refreshToken, START), cal = google.calendar("primary");
    for (const [id, d] of [["far00001", "2027-03-01"], ["near0001", "2026-10-25"], ["near0002", "2026-10-27"]] as const)
      put(cal, id, `${d}T10:00:00Z`, `${d}T11:00:00Z`);
    for (const [extId, at] of [["stale001", "2026-10-28T10:00:00Z"], ["farold01", "2027-05-01T10:00:00Z"]] as const)
      await h.service((tx) => tx.query("INSERT INTO booking_external_blocks (tenant_id,id,resource_id,starts_at,ends_at," +
        "source,created_at,connection_id,external_id) VALUES ($1,$2,$3,$4,$4::timestamptz + interval '1 hour','google',$5,$6,$7)",
      [tid, randomUUID(), res.id, at, new Date(START), cid, extId]));
    expect((await worker.runOnce()).synced).toBe(1);
    const lists = google.requestsTo("list");
    expect(lists.length).toBe(4);
    expect(lists[3]!.query).toMatchObject({
      timeMin: new Date(START - DAY).toISOString(), timeMax: new Date(START + 30 * DAY).toISOString(),
    });
    expect((await h.blocks(tid)).map((b) => b.external_id)).toEqual(["near0001", "near0002", "far00001", "farold01"]);
    expect(await h.connectionRow(tid, cid)).toMatchObject({ sync_token: null, last_error: "too_many_events" });
  } finally { await google.close(); }
});
