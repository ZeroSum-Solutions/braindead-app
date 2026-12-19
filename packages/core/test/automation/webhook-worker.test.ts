// activepieces.md W-3..W-8, W-14: signed delivery, leases, retries, dead letters, history.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNodeWebhookTransport, webhookSigningSecret, type WebhookTransport } from "../../src/index.js";
import { startFakeActivepieces, type FakeActivepieces } from "./fake-activepieces.js";
import {
  createAutomationHarness, errCode, errReason, HOUR, KEY, OTHER_KEY, waitFor, type AutomationHarness, type Tenant,
} from "./helpers.js";

let h: AutomationHarness, ap: FakeActivepieces;
const resetHooks = async () => {
  h.clock.advance(3 * HOUR);
  await h.database.pool.query("TRUNCATE webhook_delivery_attempts, webhook_deliveries, webhook_ingest_marks, webhook_endpoints");
};
beforeAll(async () => { h = await createAutomationHarness(); ap = await startFakeActivepieces(h.clock); });
afterAll(async () => { await ap?.close(); await h?.close(); });
beforeEach(resetHooks);

const sub = async (events = ["booking.created"], t: Tenant = h.a) => {
  const flowId = randomUUID().replaceAll("-", "");
  const created = await h.admin(t).createEndpoint({ url: ap.flow(flowId, { current: `whsec_${"A".repeat(43)}=` }), events }, randomUUID());
  ap.setSecrets(flowId, { current: created.signingSecret });
  return { flowId, endpoint: created.endpoint, secret: created.signingSecret };
};
const req = (t: Tenant = h.a, inp?: { email?: string; notes?: string }) => { h.clock.advance(1_000); return h.websiteRequest(t, inp); };
const drain = async (w = h.worker(), passes = 3) => { for (let i = 0; i < passes; i += 1) await w.runOnce(); };
const dels = (eid: string) => h.rows<{ id: string; status: string; attempts: number; final_reason: string | null; event_type: string }>(
  "SELECT id,status,attempts,final_reason,event_type::text AS event_type FROM webhook_deliveries WHERE endpoint_id=$1 "
  + "ORDER BY created_at,event_type", [eid]);
const del0 = async (eid: string) => (await dels(eid))[0]!;
const outcomes = (did: string) => h.rows("SELECT outcome FROM webhook_delivery_attempts WHERE delivery_id=$1 ORDER BY attempt", [did]);
const toggle = async (eid: string, enabled: boolean, rev: number) => {
  h.clock.advance(1_000); await h.admin(h.a).updateEndpoint(eid, { enabled, expectedRevision: rev }, randomUUID());
};
const replay = (did: string, actor = h.a.ownerId) => h.admin(h.a, actor).replayDelivery(did, {}, randomUUID());
const move = (id: string, stageId: string, expectedRevision: number) => {
  h.clock.advance(1_000);
  return h.session(h.a).moveDealStage(id, { pipelineId: h.a.pipelineId, stageId, expectedRevision }, randomUUID());
};
const addWon = async (name: string, pos: number) => {
  const id = randomUUID();
  await h.exec("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,'won')",
    [h.a.tenantId, id, h.a.pipelineId, name, pos]);
  return id;
};

describe("business events and delivery semantics (W-3..W-8, W-14)", () => {
  it("delivers signed lead/booking/message events, filters by subscription/time and isolates tenants (runtime role)", async () => {
    const [{ flowId, endpoint }, email] = [await sub(["lead.created", "booking.created", "message.received"]),
      `lead-${randomUUID().slice(0, 8)}@haldenrowe.example`];
    const { bookingId } = await req(h.a, { email, notes: "Check gutters?" });
    await drain();
    const evs = ap.events(flowId);
    expect(evs.map((e) => e.type).sort()).toEqual(["booking.created", "lead.created", "message.received"]);
    const lead = evs.find((e) => e.type === "lead.created")!;
    expect(lead.body).toMatchObject({ tenantId: h.a.tenantId, type: "lead.created", data: { email, name: "Rowan Halden", bookingId } });
    expect([lead.webhookId, evs.find((e) => e.type === "message.received")!.body.data,
      evs.find((e) => e.type === "booking.created")!.body.data]).toEqual([
      lead.body.id, expect.objectContaining({ body: "Check gutters?" }), expect.objectContaining({ bookingId, source: "website" }),
    ]);
    expect([(await dels(endpoint.id)).every((r) => r.status === "delivered"), ap.unsigned.length]).toEqual([true, 0]);

    const early = await h.websiteRequest(h.a); h.clock.advance(1_000);
    const f2 = await sub(); const late = await req(h.a); await req(h.b); await drain();
    expect([ap.events(f2.flowId).map((e) => e.type), ap.events(f2.flowId).map((e) => e.body.data.bookingId)])
      .toEqual([["booking.created"], [late.bookingId]]);
    expect(ap.events(f2.flowId).map((e) => e.body.data.bookingId)).not.toContain(early.bookingId);
    expect(await h.fixture.b.run(async (tx) =>
      (await tx.query("SELECT 1 FROM webhook_deliveries WHERE tenant_id=$1", [h.a.tenantId])).rowCount)).toBe(0);
  });

  it("retries with backoff, handles 3xx, dead-letters on cap/410 and replays", async () => {
    const [{ flowId, endpoint }, w] = [await sub(), h.worker()];
    ap.queue(flowId, { respond: 500 }, "drop"); await req();
    expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "retry", reason: "http_500" })]);
    expect((await w.runOnce()).claimed).toBe(0);
    h.clock.advance(1_000); expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "retry" })]);
    h.clock.advance(2_000); expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "delivered", status: 200 })]);
    const reqs = ap.received.filter((r) => r.flowId === flowId);
    expect([reqs.length, new Set(reqs.map((r) => r.headers["webhook-id"])).size, new Set(reqs.map((r) => r.raw)).size]).toEqual([3, 1, 1]);
    expect([ap.events(flowId).length, await outcomes((await del0(endpoint.id)).id)])
      .toEqual([1, [{ outcome: "failed" }, { outcome: "failed" }, { outcome: "delivered" }]]);

    const cap = await sub(); ap.queue(cap.flowId, { respond: 503 }, { respond: 503 }, { respond: 503 }); await req();
    for (let i = 0; i < 4; i += 1) { await w.runOnce(); h.clock.advance(60_000); }
    const dead = await del0(cap.endpoint.id);
    expect(dead).toMatchObject({ status: "dead", final_reason: "max_attempts", attempts: 3 });
    expect(await replay(dead.id)).toMatchObject({ status: "pending", attempts: 0, finalReason: null });
    expect(await replay(dead.id).catch(errReason)).toBe("not_dead_letter");
    await w.runOnce();
    const ids = ap.received.filter((r) => r.flowId === cap.flowId).map((r) => r.headers["webhook-id"]);
    expect([(await del0(cap.endpoint.id)).status, new Set(ids).size, ids.length,
      await replay(dead.id, h.a.staffId).catch(errCode)]).toEqual(["delivered", 1, 4, "TenantDenied"]);

    await resetHooks(); const gone = await sub(); ap.queue(gone.flowId, { respond: 410 }); await req(); await w.runOnce();
    expect(await del0(gone.endpoint.id)).toMatchObject({ status: "dead", final_reason: "endpoint_gone", attempts: 1 });
    await resetHooks(); const redir = await sub(); ap.queue(redir.flowId, { redirect: "http://169.254.169.254/latest/meta-data" });
    await req(); expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "retry", reason: "http_307" })]);
    expect((await del0(redir.endpoint.id)).status).toBe("pending");
  });

  it("splits concurrent workers, rescues crashed holder after lease expiry, and enforces W-7 lookback", async () => {
    const [{ flowId, endpoint }, w1, w2] = [await sub(), h.worker(), h.worker()];
    for (let i = 0; i < 4; i += 1) await req();
    await w1.ingest(); const [x, y] = await Promise.all([w1.claim(10), w2.claim(10)]);
    expect([x.length + y.length, new Set([...x, ...y].map((c) => c.deliveryId)).size]).toEqual([4, 4]);
    await Promise.all([...x.map((c) => w1.step(c)), ...y.map((c) => w2.step(c))]);
    expect(ap.received.filter((r) => r.flowId === flowId)).toHaveLength(4);

    await req(); await w1.ingest(); const [lease] = await w1.claim(1);
    const hang: WebhookTransport = { post: () => new Promise(() => undefined) };
    void h.worker({}, { transport: hang }).step(lease!).catch(() => undefined);
    await waitFor(async () => Boolean((await h.rows("SELECT 1 FROM webhook_delivery_attempts WHERE delivery_id=$1",
      [lease!.deliveryId])).length), "hanging attempt open");
    expect(await h.worker().claim(5)).toHaveLength(0); h.clock.advance(31_000);
    expect((await h.worker().runOnce()).results).toEqual([expect.objectContaining({ outcome: "delivered" })]);
    expect(await outcomes(lease!.deliveryId)).toEqual([{ outcome: "lost" }, { outcome: "delivered" }]);
    expect((await dels(endpoint.id)).find((d) => d.id === lease!.deliveryId)).toMatchObject({ status: "delivered" });

    const lb = await sub(); h.clock.advance(5_000); await h.websiteRequest(h.a); await drain();
    expect(ap.events(lb.flowId)).toHaveLength(1); h.clock.advance(-3_000);
    const late = await h.websiteRequest(h.a); h.clock.advance(10_000); await drain();
    expect(ap.events(lb.flowId).map((e) => e.body.data.bookingId)).toContain(late.bookingId);
  });

  it("dead-letters disabled endpoints, mutated private URLs, DNS rebinding and rotates secrets (W-5, W-6)", async () => {
    const [w, dis] = [h.worker(), await sub()]; await req(); await w.ingest();
    await h.admin(h.a).updateEndpoint(dis.endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID());
    await w.runOnce(); expect(await del0(dis.endpoint.id)).toMatchObject({ status: "dead", final_reason: "endpoint_disabled" });

    const priv = await sub(); await req(); await w.ingest();
    await h.database.pool.query("UPDATE webhook_endpoints SET url='https://10.0.0.5/hook' WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, priv.endpoint.id]);
    await w.runOnce(); expect(await del0(priv.endpoint.id)).toMatchObject({ status: "dead", final_reason: "url_refused" });

    await resetHooks(); const rebind = await sub();
    await h.database.pool.query("UPDATE webhook_endpoints SET url='https://hooks.rebind.example/flow' WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, rebind.endpoint.id]);
    await req();
    const t = createNodeWebhookTransport({ lookup: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
    expect((await h.worker({ allowLoopback: false }, { transport: t }).runOnce()).results)
      .toEqual([{ outcome: "dead", reason: "url_refused" }]);
    const row = await del0(rebind.endpoint.id);
    expect(row).toMatchObject({ status: "dead", final_reason: "url_refused", attempts: 1 });
    expect(await h.rows("SELECT outcome, error_code FROM webhook_delivery_attempts WHERE delivery_id=$1", [row.id]))
      .toEqual([{ outcome: "failed", error_code: "address_refused" }]);

    await resetHooks(); const { flowId, endpoint, secret } = await sub();
    const rot = await h.admin(h.a).rotateEndpointSecret(endpoint.id, { graceMinutes: 60 }, randomUUID());
    expect(rot.signingSecret).not.toBe(secret); await req(); await drain();
    expect([ap.events(flowId).length, String(ap.received.at(-1)!.headers["webhook-signature"]).split(" ").length]).toEqual([1, 2]);
    h.clock.advance(61 * 60_000); await h.websiteRequest(h.a); await drain(); expect(ap.unsigned.length).toBeGreaterThan(0);
    ap.setSecrets(flowId, { current: rot.signingSecret }); h.clock.advance(10 * 60_000); await drain();
    expect([ap.events(flowId).length, String(ap.received.at(-1)!.headers["webhook-signature"]).split(" ").length]).toEqual([2, 1]);
    const kr = await sub(); await req(); await drain(h.worker({}, { keys: { current: OTHER_KEY, previous: KEY } }));
    expect(ap.events(kr.flowId)).toHaveLength(1);
    expect(webhookSigningSecret(OTHER_KEY, h.a.tenantId, kr.endpoint.id, 1))
      .not.toBe(webhookSigningSecret(KEY, h.a.tenantId, kr.endpoint.id, 1));
  });
});

describe("approvals, history and fairness (A-8, A-10, W-4, W-7)", () => {
  let hour = 200;
  const approvedBooking = async (expiresInMinutes = 10_080) => {
    const { principal } = await h.mint(["bookings:propose"], h.a, { name: "Booking flow" });
    const startsAt = new Date(Math.ceil(h.clock.now().getTime() / HOUR) * HOUR + (hour++) * HOUR).toISOString();
    const prop = await h.inbound().propose(principal,
      { action: "booking.create", input: { resourceId: h.a.resourceId, startsAt }, expiresInMinutes }, randomUUID());
    await h.session(h.a).approveApproval(prop.id, {}, randomUUID()); return prop.id;
  };

  it("stops on approval revocation/expiry, judges deal.won from history, binds replays and ingests fresh first", async () => {
    const [{ flowId, endpoint }, w] = [await sub(), h.worker()];
    h.clock.advance(1_000); await approvedBooking(); await drain(); expect(ap.events(flowId)).toHaveLength(1);
    h.clock.advance(1_000); const queued = await approvedBooking(); await w.ingest();
    await h.session(h.a).revokeApproval(queued, {}, randomUUID()); await w.runOnce();
    expect([ap.events(flowId).length, (await dels(endpoint.id)).map((r) => r.final_reason)]).toEqual([1, [null, "approval_withdrawn"]]);
    h.clock.advance(1_000); const early = await approvedBooking();
    await h.session(h.a).revokeApproval(early, {}, randomUUID()); await drain();
    expect([(await dels(endpoint.id)).length, ap.events(flowId).length]).toEqual([2, 1]);
    await resetHooks(); const exp = await sub(); h.clock.advance(1_000); await approvedBooking(5);
    await w.ingest(); h.clock.advance(6 * 60_000); await w.runOnce();
    expect([ap.events(exp.flowId).length, await del0(exp.endpoint.id)])
      .toEqual([0, expect.objectContaining({ status: "dead", final_reason: "approval_withdrawn" })]);

    await resetHooks(); const [df, s] = [await sub(["deal.won"]), h.session(h.a)];
    const [won2, won3] = [await addWon("Won again", 2), await addWon("Won late", 3)];
    h.clock.advance(1_000);
    const cid = (await s.upsertContact({ email: `d-${randomUUID().slice(0, 8)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const id = (await s.createDeal({ contactId: cid, pipelineId: h.a.pipelineId, stageId: h.a.openStage, title: "Gutters" },
      randomUUID())).result.id;
    await drain(); expect(ap.events(df.flowId)).toHaveLength(0);
    const price = (amt: number, rev: number) => {
      h.clock.advance(1_000);
      return s.setDealDetails(id, { expectedRevision: rev, value: { amountMinor: amt, currency: "USD" }, leadSource: null }, randomUUID());
    };
    await price(5_000, 1); const won = await move(id, h.a.wonStage, 2);
    await move(id, won2, 3); await move(id, h.a.openStage, 4); await price(9_000, 5); await drain();
    expect(ap.events(df.flowId).map((e) => e.body.data)).toEqual([expect.objectContaining({
      dealId: id, stageId: h.a.wonStage, title: "Gutters", valueMinor: 5_000, currency: "USD", wonAt: won.result.updatedAt,
    })]);
    await move(id, won3, 6); await drain();
    expect(ap.events(df.flowId).map((e) => e.body.data)).toEqual([
      expect.objectContaining({ stageId: h.a.wonStage, valueMinor: 5_000 }),
      expect.objectContaining({ stageId: won3, valueMinor: 9_000 }),
    ]);

    await resetHooks(); const act = await sub(); await req(); await w.ingest();
    await toggle(act.endpoint.id, false, 1); await toggle(act.endpoint.id, true, 2); await w.runOnce();
    const old = await del0(act.endpoint.id);
    expect([ap.events(act.flowId).length, old])
      .toEqual([0, expect.objectContaining({ status: "dead", final_reason: "endpoint_disabled" })]);
    await req(); await replay(old.id); await drain(); expect(ap.events(act.flowId)).toHaveLength(2);
    await resetHooks(); const b = await sub(); ap.queue(b.flowId, { respond: 410 }, { respond: 503 });
    await req(); await w.runOnce();
    const dead = await del0(b.endpoint.id); expect(dead).toMatchObject({ status: "dead", final_reason: "endpoint_gone" });
    h.clock.advance(1_000); await replay(dead.id); await w.runOnce();
    expect((await del0(b.endpoint.id)).status).toBe("pending");
    await toggle(b.endpoint.id, false, 1); await toggle(b.endpoint.id, true, 2); h.clock.advance(60_000); await w.runOnce();
    expect(await del0(b.endpoint.id)).toMatchObject({ status: "dead", final_reason: "endpoint_disabled" });
    expect(ap.received.filter((r) => r.flowId === b.flowId)).toHaveLength(2);
    h.clock.advance(1_000); await replay(dead.id); await w.runOnce();
    expect([(await del0(b.endpoint.id)).status, ap.events(b.flowId).length]).toEqual(["delivered", 1]);

    await resetHooks(); const [e1, e2] = [await sub(), await sub(["booking.created"], h.b)];
    await h.worker().ingest(); h.clock.advance(1_000); const fresh = await sub(); await req();
    const narrow = h.worker({ ingestEndpoints: 1 });
    await narrow.ingest(); expect([(await dels(fresh.endpoint.id)).length, (await dels(e1.endpoint.id)).length]).toEqual([1, 0]);
    await narrow.ingest(); await narrow.ingest();
    expect([(await dels(e1.endpoint.id)).length, (await dels(e2.endpoint.id)).length]).toEqual([1, 0]);
  });
});
