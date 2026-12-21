// activepieces.md W-3..W-8, W-14: signed delivery, leases, retries, dead letters, history.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createNodeWebhookTransport, webhookSigningSecret, type WebhookTransport } from "../../src/index.js";
import { startFakeActivepieces, type FakeActivepieces } from "./fake-activepieces.js";
import { errCode, errReason, HOUR, KEY, OTHER_KEY, useAutomationSuite, waitFor, type Tenant } from "./helpers.js";

let ap: FakeActivepieces;
const s = useAutomationSuite({
  afterInit: async (h) => { ap = await startFakeActivepieces(h.clock); },
  afterAll: async () => { await ap?.close(); },
});
const resetHooks = async () => {
  s.adv(3 * HOUR);
  await s.pool("TRUNCATE webhook_delivery_attempts, webhook_deliveries, webhook_ingest_marks, webhook_endpoints");
};
beforeEach(resetHooks);

const sub = async (events = ["booking.created"], t: Tenant = s.a) => {
  const flowId = randomUUID().replaceAll("-", "");
  const url = ap.flow(flowId, { current: `whsec_${"A".repeat(43)}=` });
  const created = await s.h.admin(t).createEndpoint({ url, events }, randomUUID());
  ap.setSecrets(flowId, { current: created.signingSecret });
  return { flowId, endpoint: created.endpoint, secret: created.signingSecret };
};
const req = (t: Tenant = s.a, inp?: { email?: string; notes?: string }) => { s.adv(1_000); return s.h.websiteRequest(t, inp); };
const drain = async (w = s.w(), passes = 3) => { for (let i = 0; i < passes; i += 1) await w.runOnce(); };
const dels = (eid: string) => s.rows<{ id: string; status: string; attempts: number; final_reason: string | null; event_type: string }>(
  "SELECT id,status,attempts,final_reason,event_type::text AS event_type FROM webhook_deliveries "
  + "WHERE endpoint_id=$1 ORDER BY created_at,event_type", [eid]);
const del0 = async (eid: string) => (await dels(eid))[0]!;
const outcomes = (did: string) => s.rows("SELECT outcome FROM webhook_delivery_attempts WHERE delivery_id=$1 ORDER BY attempt", [did]);
const toggle = async (eid: string, enabled: boolean, rev: number) => {
  s.adv(1_000); await s.adminA().updateEndpoint(eid, { enabled, expectedRevision: rev }, randomUUID());
};
const replay = (did: string, actor = s.a.ownerId) => s.adminA(actor).replayDelivery(did, {}, randomUUID());
const move = (id: string, stageId: string, expectedRevision: number) => {
  s.adv(1_000);
  return s.sessA().moveDealStage(id, { pipelineId: s.a.pipelineId, stageId, expectedRevision }, randomUUID());
};
const addWon = async (name: string, pos: number) => {
  const id = randomUUID();
  await s.exec("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,$5,'won')",
    [s.a.tenantId, id, s.a.pipelineId, name, pos]);
  return id;
};

describe("business events and delivery semantics (W-3..W-8, W-14)", () => {
  it("delivers signed lead/booking/message events, filters by subscription/time and isolates tenants (runtime role)", async () => {
    const [{ flowId, endpoint }, email] = [await sub(["lead.created", "booking.created", "message.received"]),
      `lead-${randomUUID().slice(0, 8)}@haldenrowe.example`];
    const { bookingId } = await req(s.a, { email, notes: "Check gutters?" });
    await drain();
    const evs = ap.events(flowId), lead = evs.find((e) => e.type === "lead.created")!;
    expect([evs.map((e) => e.type).sort(), lead.body, lead.webhookId,
      evs.find((e) => e.type === "message.received")!.body.data, evs.find((e) => e.type === "booking.created")!.body.data,
      (await dels(endpoint.id)).every((r) => r.status === "delivered"), ap.unsigned.length]).toEqual([
      ["booking.created", "lead.created", "message.received"],
      expect.objectContaining({ tenantId: s.a.tenantId, type: "lead.created",
        data: expect.objectContaining({ email, name: "Rowan Halden", bookingId }) }),
      lead.body.id, expect.objectContaining({ body: "Check gutters?" }), expect.objectContaining({ bookingId, source: "website" }), true, 0,
    ]);

    const early = await s.h.websiteRequest(s.a); s.adv(1_000);
    const f2 = await sub(), late = await req(s.a); await req(s.b); await drain();
    const gotIds = ap.events(f2.flowId).map((e) => e.body.data.bookingId);
    expect([ap.events(f2.flowId).map((e) => e.type), gotIds, gotIds.includes(early.bookingId),
      await s.h.fixture.b.run(async (tx) =>
        (await tx.query("SELECT 1 FROM webhook_deliveries WHERE tenant_id=$1", [s.a.tenantId])).rowCount)])
      .toEqual([["booking.created"], [late.bookingId], false, 0]);
  });

  it("retries with backoff, handles 3xx, dead-letters on cap/410 and replays", async () => {
    const [{ flowId, endpoint }, w] = [await sub(), s.w()];
    ap.queue(flowId, { respond: 500 }, "drop"); await req();
    expect([(await w.runOnce()).results, (await w.runOnce()).claimed])
      .toEqual([[expect.objectContaining({ outcome: "retry", reason: "http_500" })], 0]);
    s.adv(1_000); expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "retry" })]);
    s.adv(2_000); expect((await w.runOnce()).results).toEqual([expect.objectContaining({ outcome: "delivered", status: 200 })]);
    const reqs = ap.received.filter((r) => r.flowId === flowId);
    expect([reqs.length, new Set(reqs.map((r) => r.headers["webhook-id"])).size, new Set(reqs.map((r) => r.raw)).size,
      ap.events(flowId).length, await outcomes((await del0(endpoint.id)).id)])
      .toEqual([3, 1, 1, 1, [{ outcome: "failed" }, { outcome: "failed" }, { outcome: "delivered" }]]);

    const cap = await sub(); ap.queue(cap.flowId, { respond: 503 }, { respond: 503 }, { respond: 503 }); await req();
    for (let i = 0; i < 4; i += 1) { await w.runOnce(); s.adv(60_000); }
    const dead = await del0(cap.endpoint.id);
    expect([dead, await replay(dead.id), await replay(dead.id).catch(errReason)]).toEqual([
      expect.objectContaining({ status: "dead", final_reason: "max_attempts", attempts: 3 }),
      expect.objectContaining({ status: "pending", attempts: 0, finalReason: null }), "not_dead_letter",
    ]);
    await w.runOnce();
    const ids = ap.received.filter((r) => r.flowId === cap.flowId).map((r) => r.headers["webhook-id"]);
    expect([(await del0(cap.endpoint.id)).status, new Set(ids).size, ids.length,
      await replay(dead.id, s.a.staffId).catch(errCode)]).toEqual(["delivered", 1, 4, "TenantDenied"]);

    await resetHooks(); const gone = await sub(); ap.queue(gone.flowId, { respond: 410 }); await req(); await w.runOnce();
    expect(await del0(gone.endpoint.id)).toMatchObject({ status: "dead", final_reason: "endpoint_gone", attempts: 1 });
    await resetHooks(); const redir = await sub(); ap.queue(redir.flowId, { redirect: "http://169.254.169.254/latest/meta-data" });
    await req();
    expect([(await w.runOnce()).results, (await del0(redir.endpoint.id)).status])
      .toEqual([[expect.objectContaining({ outcome: "retry", reason: "http_307" })], "pending"]);
  });

  it("splits concurrent workers, rescues crashed holder after lease expiry, and enforces W-7 lookback", async () => {
    const [{ flowId, endpoint }, w1, w2] = [await sub(), s.w(), s.w()];
    for (let i = 0; i < 4; i += 1) await req();
    await w1.ingest(); const [x, y] = await Promise.all([w1.claim(10), w2.claim(10)]);
    expect([x.length + y.length, new Set([...x, ...y].map((c) => c.deliveryId)).size]).toEqual([4, 4]);
    await Promise.all([...x.map((c) => w1.step(c)), ...y.map((c) => w2.step(c))]);
    expect(ap.received.filter((r) => r.flowId === flowId)).toHaveLength(4);

    await req(); await w1.ingest(); const [lease] = await w1.claim(1);
    const hang: WebhookTransport = { post: () => new Promise(() => undefined) };
    void s.w({}, { transport: hang }).step(lease!).catch(() => undefined);
    await waitFor(async () => Boolean((await s.rows("SELECT 1 FROM webhook_delivery_attempts WHERE delivery_id=$1",
      [lease!.deliveryId])).length), "hanging attempt open");
    expect(await s.w().claim(5)).toHaveLength(0); s.adv(31_000);
    expect([(await s.w().runOnce()).results, await outcomes(lease!.deliveryId),
      (await dels(endpoint.id)).find((d) => d.id === lease!.deliveryId)]).toEqual([
      [expect.objectContaining({ outcome: "delivered" })], [{ outcome: "lost" }, { outcome: "delivered" }],
      expect.objectContaining({ status: "delivered" }),
    ]);

    const lb = await sub(); s.adv(5_000); await s.h.websiteRequest(s.a); await drain();
    expect(ap.events(lb.flowId)).toHaveLength(1); s.adv(-3_000);
    const late = await s.h.websiteRequest(s.a); s.adv(10_000); await drain();
    expect(ap.events(lb.flowId).map((e) => e.body.data.bookingId)).toContain(late.bookingId);
  });

  it("dead-letters disabled endpoints, mutated private URLs, DNS rebinding and rotates secrets (W-5, W-6)", async () => {
    const [w, dis] = [s.w(), await sub()]; await req(); await w.ingest();
    await s.adminA().updateEndpoint(dis.endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID());
    await w.runOnce(); expect(await del0(dis.endpoint.id)).toMatchObject({ status: "dead", final_reason: "endpoint_disabled" });

    const priv = await sub(); await req(); await w.ingest();
    await s.pool("UPDATE webhook_endpoints SET url='https://10.0.0.5/hook' WHERE tenant_id=$1 AND id=$2", [s.a.tenantId, priv.endpoint.id]);
    await w.runOnce(); expect(await del0(priv.endpoint.id)).toMatchObject({ status: "dead", final_reason: "url_refused" });

    await resetHooks(); const rebind = await sub();
    await s.pool("UPDATE webhook_endpoints SET url='https://hooks.rebind.example/flow' WHERE tenant_id=$1 AND id=$2",
      [s.a.tenantId, rebind.endpoint.id]);
    await req();
    const t = createNodeWebhookTransport({ lookup: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
    expect((await s.w({ allowLoopback: false }, { transport: t }).runOnce()).results).toEqual([{ outcome: "dead", reason: "url_refused" }]);
    const row = await del0(rebind.endpoint.id);
    expect([row, await s.rows("SELECT outcome, error_code FROM webhook_delivery_attempts WHERE delivery_id=$1", [row.id])])
      .toEqual([expect.objectContaining({ status: "dead", final_reason: "url_refused", attempts: 1 }),
        [{ outcome: "failed", error_code: "address_refused" }]]);

    await resetHooks(); const { flowId, endpoint, secret } = await sub();
    const rot = await s.adminA().rotateEndpointSecret(endpoint.id, { graceMinutes: 60 }, randomUUID());
    expect(rot.signingSecret).not.toBe(secret); await req(); await drain();
    expect([ap.events(flowId).length, String(ap.received.at(-1)!.headers["webhook-signature"]).split(" ").length]).toEqual([1, 2]);
    s.adv(61 * 60_000); await s.h.websiteRequest(s.a); await drain(); expect(ap.unsigned.length).toBeGreaterThan(0);
    ap.setSecrets(flowId, { current: rot.signingSecret }); s.adv(10 * 60_000); await drain();
    expect([ap.events(flowId).length, String(ap.received.at(-1)!.headers["webhook-signature"]).split(" ").length]).toEqual([2, 1]);
    const kr = await sub(); await req(); await drain(s.w({}, { keys: { current: OTHER_KEY, previous: KEY } }));
    expect([ap.events(kr.flowId).length,
      webhookSigningSecret(OTHER_KEY, s.a.tenantId, kr.endpoint.id, 1) !== webhookSigningSecret(KEY, s.a.tenantId, kr.endpoint.id, 1)])
      .toEqual([1, true]);
  });
});

describe("approvals, history and fairness (A-8, A-10, W-4, W-7)", () => {
  let hour = 200;
  const approvedBooking = async (expiresInMinutes = 10_080) => {
    const { principal } = await s.mint(["bookings:propose"], s.a, { name: "Booking flow" });
    const startsAt = new Date(Math.ceil(s.h.clock.now().getTime() / HOUR) * HOUR + (hour++) * HOUR).toISOString();
    const prop = await s.inb().propose(principal,
      { action: "booking.create", input: { resourceId: s.a.resourceId, startsAt }, expiresInMinutes }, randomUUID());
    await s.sessA().approveApproval(prop.id, {}, randomUUID()); return prop.id;
  };

  it("stops on approval revocation/expiry, judges deal.won from history, binds replays and ingests fresh first", async () => {
    const [{ flowId, endpoint }, w] = [await sub(), s.w()];
    s.adv(1_000); await approvedBooking(); await drain(); expect(ap.events(flowId)).toHaveLength(1);
    s.adv(1_000); const queued = await approvedBooking(); await w.ingest();
    await s.sessA().revokeApproval(queued, {}, randomUUID()); await w.runOnce();
    expect([ap.events(flowId).length, (await dels(endpoint.id)).map((r) => r.final_reason)]).toEqual([1, [null, "approval_withdrawn"]]);
    s.adv(1_000); const early = await approvedBooking();
    await s.sessA().revokeApproval(early, {}, randomUUID()); await drain();
    expect([(await dels(endpoint.id)).length, ap.events(flowId).length]).toEqual([2, 1]);
    await resetHooks(); const exp = await sub(); s.adv(1_000); await approvedBooking(5);
    await w.ingest(); s.adv(6 * 60_000); await w.runOnce();
    expect([ap.events(exp.flowId).length, await del0(exp.endpoint.id)])
      .toEqual([0, expect.objectContaining({ status: "dead", final_reason: "approval_withdrawn" })]);

    await resetHooks(); const [df, sess] = [await sub(["deal.won"]), s.sessA()];
    const [won2, won3] = [await addWon("Won again", 2), await addWon("Won late", 3)];
    s.adv(1_000);
    const cid = (await sess.upsertContact(
      { email: `d-${randomUUID().slice(0, 8)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const id = (await sess.createDeal(
      { contactId: cid, pipelineId: s.a.pipelineId, stageId: s.a.openStage, title: "Gutters" }, randomUUID())).result.id;
    await drain(); expect(ap.events(df.flowId)).toHaveLength(0);
    const price = (amt: number, rev: number) => {
      s.adv(1_000);
      return sess.setDealDetails(id,
        { expectedRevision: rev, value: { amountMinor: amt, currency: "USD" }, leadSource: null }, randomUUID());
    };
    await price(5_000, 1); const won = await move(id, s.a.wonStage, 2);
    await move(id, won2, 3); await move(id, s.a.openStage, 4); await price(9_000, 5); await drain();
    expect(ap.events(df.flowId).map((e) => e.body.data)).toEqual([expect.objectContaining({
      dealId: id, stageId: s.a.wonStage, title: "Gutters", valueMinor: 5_000, currency: "USD", wonAt: won.result.updatedAt,
    })]);
    await move(id, won3, 6); await drain();
    expect(ap.events(df.flowId).map((e) => e.body.data)).toEqual([
      expect.objectContaining({ stageId: s.a.wonStage, valueMinor: 5_000 }),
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
    s.adv(1_000); await replay(dead.id); await w.runOnce();
    expect((await del0(b.endpoint.id)).status).toBe("pending");
    await toggle(b.endpoint.id, false, 1); await toggle(b.endpoint.id, true, 2); s.adv(60_000); await w.runOnce();
    expect([await del0(b.endpoint.id), ap.received.filter((r) => r.flowId === b.flowId).length])
      .toEqual([expect.objectContaining({ status: "dead", final_reason: "endpoint_disabled" }), 2]);
    s.adv(1_000); await replay(dead.id); await w.runOnce();
    expect([(await del0(b.endpoint.id)).status, ap.events(b.flowId).length]).toEqual(["delivered", 1]);

    await resetHooks(); const [e1, e2] = [await sub(), await sub(["booking.created"], s.b)];
    await s.w().ingest(); s.adv(1_000); const fresh = await sub(); await req();
    const narrow = s.w({ ingestEndpoints: 1 });
    await narrow.ingest(); expect([(await dels(fresh.endpoint.id)).length, (await dels(e1.endpoint.id)).length]).toEqual([1, 0]);
    await narrow.ingest(); await narrow.ingest();
    expect([(await dels(e1.endpoint.id)).length, (await dels(e2.endpoint.id)).length]).toEqual([1, 0]);
  });
});
