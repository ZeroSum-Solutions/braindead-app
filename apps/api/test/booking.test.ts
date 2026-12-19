import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiErrorBodySchema, bookingPageSchema, cancelBookingOutputSchema, contactPageSchema,
  createBookingOutputSchema, dealPageSchema, setBookingOutcomeOutputSchema, slotsResponseSchema,} from "@zs/contracts";
import { addResource, api, expectErr } from "./api-test-kit.js";
import { call, contactAndDeal, createApiHarness, NOW, signedInMember, tokenFor, type ApiHarness } from "./helpers.js";
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => { await h?.close(); });
const B = "/v1/booking/bookings";
const book = (startsAt: string, key = randomUUID(), resourceId = h.a.resourceId) =>
  api(h.app, h.a.token).post(B, { resourceId, startsAt }, { key });
const idOf = (res: { body: unknown }) => createBookingOutputSchema.parse(res.body).result.id;

describe("POST /v1/booking/bookings, slots, year bounds, cancel & outcome", () => {
  it("resolves overlap race, enforces idempotency replay & cross-route reuse, validates errors", async () => {
    const a = api(h.app, h.a.token);
    const [r1, r2] = await Promise.all([book("2026-10-19T10:00:00.000Z"), book("2026-10-19T10:30:00.000Z")]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expectErr(r1.status === 409 ? r1 : r2, 409, "Conflict", { reason: "slot_unavailable" });
    expect(bookingPageSchema.parse((await a.get(B)).body).items.filter((i) => i.startsAt.startsWith("2026-10-19T10:"))).toHaveLength(1);
    const key = randomUUID(); const first = await book("2026-10-19T12:00:00.000Z", key);
    expect(await book("2026-10-19T12:00:00.000Z", key)).toMatchObject({ status: 201, body: first.body });
    expectErr(await book("2026-10-19T14:00:00.000Z", key), 409, "Conflict", { reason: "idempotency_key_reused" });
    const cross = randomUUID(); expect((await book("2026-10-19T16:00:00.000Z", cross)).status).toBe(201);
    const { contactId } = await contactAndDeal(h, h.a, "reuse@example.com");
    const [c0, d0] = await Promise.all([a.get("/v1/crm/contacts?limit=100"), a.get("/v1/crm/deals?limit=100")]);
    expectErr(await a.post("/v1/crm/contacts", { displayName: "Reuse", email: "reuse-key@example.com" }, { key: cross }),
      409, "Conflict", { reason: "idempotency_key_reused" });
    expectErr(await a.post("/v1/crm/deals", { contactId, pipelineId: h.a.pipelineId, stageId: h.a.stages[0], title: "Reuse" },
      { key: cross }), 409, "Conflict", { reason: "idempotency_key_reused" });
    expect([contactPageSchema.parse((await a.get("/v1/crm/contacts?limit=100")).body),
      dealPageSchema.parse((await a.get("/v1/crm/deals?limit=100")).body)])
      .toEqual([contactPageSchema.parse(c0.body), dealPageSchema.parse(d0.body)]);
    const bad = expectErr(await a.post(B, { resourceId: "not-a-uuid", startsAt: "tomorrow", extra: 1 }), 400, "ValidationFailed");
    expect((bad.details.issues as { path: string }[]).map((i) => i.path)).toEqual(expect.arrayContaining(["resourceId", "startsAt"]));
    const mal = await h.app.request(B, {
      method: "POST", body: "{",
      headers: { Authorization: `Bearer ${h.a.token}`, "Content-Type": "application/json", "Idempotency-Key": "k" },});
    expect(mal.status).toBe(400); apiErrorBodySchema.parse(await mal.json());
    expectErr(await a.post(B, { resourceId: h.a.resourceId, startsAt: "2026-10-19T15:00:00.000Z" }, { key: null }),
      400, "ValidationFailed");
    expectErr(await a.post(B, { resourceId: h.a.resourceId, startsAt: "x".repeat(70000) }), 413, "ValidationFailed");
  });

  it("handles multi-resource, abutting, slots, year 0001..9999 bounds (B-3), cancel & outcome (B-29..B-47)", async () => {
    const [a, b] = [api(h.app, h.a.token), api(h.app, h.b.token)];
    const [m1, m2] = [await addResource(h, h.a.tenantId), await addResource(h, h.a.tenantId)];
    const pair = await Promise.all([m1, m2].map((id) => book("2026-10-19T09:00:00.000Z", randomUUID(), id)));
    expect(pair.map((r) => [r.status, createBookingOutputSchema.parse(r.body).result.resourceId])).toEqual([[201, m1], [201, m2]]);
    const [h1, h2] = [await addResource(h, h.a.tenantId, { stepMinutes: 30 }), await addResource(h, h.a.tenantId, { stepMinutes: 30 })];
    expect((await book("2026-10-19T10:00:00.000Z", randomUUID(), h1)).status).toBe(201);
    expectErr(await book("2026-10-19T10:30:00.000Z", randomUUID(), h1), 409, "Conflict", { reason: "slot_unavailable" });
    expect((await book("2026-10-19T10:30:00.000Z", randomUUID(), h2)).status).toBe(201);
    const ab = await addResource(h, h.a.tenantId); const ab1 = await book("2026-10-19T10:00:00.000Z", randomUUID(), ab);
    expect([ab1.status, (await book("2026-10-19T11:00:00.000Z", randomUUID(), ab)).status,
      createBookingOutputSchema.parse(ab1.body).result.endsAt]).toEqual([201, 201, "2026-10-19T11:00:00.000Z"]);
    expect((await book("2026-10-19T14:30:00.000Z")).status).toBe(201);
    const q = `resourceId=${h.a.resourceId}&from=2026-10-19T09:00:00.000Z&to=2026-10-19T17:00:00.000Z&zone=America/New_York`;
    const slots = slotsResponseSchema.parse((await a.get(`/v1/booking/slots?${q}`)).body);
    const starts = slots.slots.map((s) => s.startsAt);
    expect([slots.zone, slots.slots.find((s) => s.startsAt === "2026-10-19T09:00:00.000Z")?.localStart])
      .toEqual(["America/New_York", "2026-10-19T05:00:00"]);
    for (const t of ["2026-10-19T14:00:00.000Z", "2026-10-19T14:30:00.000Z", "2026-10-19T15:00:00.000Z"]) expect(starts).not.toContain(t);
    expectErr(await a.get(`/v1/booking/slots?resourceId=${h.a.resourceId}`), 400, "ValidationFailed");
    const counts = () => h.fixture.service(async (tx) => (await tx.query(
      `SELECT (SELECT count(*) FROM bookings WHERE tenant_id=$1) AS b,(SELECT count(*) FROM actions WHERE tenant_id=$1) AS a,
         (SELECT count(*) FROM outbox WHERE tenant_id=$1) AS o`, [h.a.tenantId])).rows[0]);
    const y0 = "0000-12-31T23:00:00.000Z"; const before = await counts();
    for (const r of [await book(y0), await a.get(`/v1/booking/slots?resourceId=${h.a.resourceId}&from=${y0}&to=0001-01-01T01:00:00.000Z`),
      await a.get(`${B}?from=${y0}`), await a.get(`${B}?to=${y0}`),]) expectErr(r, 400, "ValidationFailed");
    expect(await counts()).toEqual(before);
    for (const [f, t] of [
      ["0001-01-01T00:00:00.000Z", "0001-01-01T01:00:00.000Z"], ["9999-12-31T00:00:00.000Z", "9999-12-31T23:59:59.999Z"],
    ]) expect([(await a.get(`/v1/booking/slots?resourceId=${h.a.resourceId}&from=${f}&to=${t}`)).status,
      (await a.get(`${B}?from=${f}&to=${t}`)).status]).toEqual([200, 200]);
    const listed = async (qs: string) => bookingPageSchema.parse((await a.get(`${B}?${qs}`)).body).items.map((i) => i.id);
    const started = async (startsAt: string, endsAt: string) => {
      const id = randomUUID();
      await h.fixture.service((tx) => tx.query(
        `INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,
           buffer_before_minutes,buffer_after_minutes,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$4,$5,0,0,'confirmed',$6)`, [h.a.tenantId, id, h.a.resourceId, startsAt, endsAt, NOW]));
      return id;
    };
    const c1 = idOf(await book("2026-10-26T09:00:00.000Z"));
    const win = "from=2026-10-26T00:00:00.000Z&to=2026-10-27T00:00:00.000Z";
    expect(await listed(win)).toContain(c1);
    expect(cancelBookingOutputSchema.parse((await a.post(`${B}/${c1}/cancel`, { reason: "Owner is away" })).body).result)
      .toMatchObject({ booking: { id: c1, status: "cancelled" }, reason: "Owner is away", customerNotice: "no_customer" });
    expect([(await listed(win)).includes(c1), (await listed(`${win}&status=cancelled`)).includes(c1),
      (await listed(`${win}&status=all`)).includes(c1), (await a.get(`${B}?status=nope`)).status,
      (await book("2026-10-26T09:00:00.000Z")).status]).toEqual([false, true, true, 400, 201]);
    expect((await a.get(`${B}/${c1}`)).body).toMatchObject({ id: c1, cancellationReason: "Owner is away" });
    const c2 = idOf(await book("2026-10-26T11:00:00.000Z")); const ck = randomUUID();
    const cf = await a.post(`${B}/${c2}/cancel`, {}, { key: ck });
    expect(await a.post(`${B}/${c2}/cancel`, {}, { key: ck })).toMatchObject({ status: 200, body: cf.body });
    expect(cancelBookingOutputSchema.parse((await a.post(`${B}/${c2}/cancel`, { reason: "Different" })).body).result)
      .toMatchObject({ customerNotice: "already_cancelled", reason: null });
    expect((await a.post(`${B}/${c2}/cancel`, { reason: "Changed body" }, { key: ck })).status).toBe(409);
    const c3 = idOf(await book("2026-10-26T13:00:00.000Z"));
    expect([(await a.post(`${B}/${c3}/cancel`, {}, { key: null })).status,
      (await a.post(`${B}/${c3}/cancel`, { reason: "x".repeat(501) })).status,
      (await a.post(`${B}/${c3}/cancel`, { surprise: 1 })).status, (await b.post(`${B}/${c3}/cancel`, {})).status,
      (await a.post(`${B}/${randomUUID()}/cancel`, {})).status,
      (await call(h.app, "POST", `${B}/${c3}/cancel`, { key: randomUUID(), body: {} })).status,
      "cancellationReason" in (await a.get(`${B}/${c3}`)).body,]).toEqual([400, 400, 400, 404, 404, 401, false]);
    const o1 = await started("2026-09-14T09:00:00.000Z", "2026-09-14T10:00:00.000Z");
    const row = async () => bookingPageSchema.parse((await a.get(`${B}?from=2026-09-14T00:00:00.000Z&to=2026-09-15T00:00:00.000Z`))
      .body).items.find((i) => i.id === o1);
    expect(await row()).not.toHaveProperty("outcome");
    expect(setBookingOutcomeOutputSchema.parse((await a.post(`${B}/${o1}/outcome`, { outcome: "completed" })).body).result)
      .toMatchObject({ booking: { id: o1, status: "confirmed" }, outcome: "completed", outcomeAt: NOW, changed: true });
    expect((await a.get(`${B}/${o1}`)).body).toMatchObject({ id: o1, outcome: "completed", outcomeAt: NOW });
    expect([setBookingOutcomeOutputSchema.parse((await a.post(`${B}/${o1}/outcome`, { outcome: "no_show" })).body).result.changed,
      setBookingOutcomeOutputSchema.parse((await a.post(`${B}/${o1}/outcome`, { outcome: "no_show" })).body).result.changed,
      (await row())?.outcome,]).toEqual([true, false, "no_show"]);
    const o2 = await started("2026-09-14T11:00:00.000Z", "2026-09-14T12:00:00.000Z"); const ok = randomUUID();
    const of = await a.post(`${B}/${o2}/outcome`, { outcome: "completed" }, { key: ok });
    expect(await a.post(`${B}/${o2}/outcome`, { outcome: "completed" }, { key: ok })).toMatchObject({ status: 200, body: of.body });
    expectErr(await a.post(`${B}/${o2}/outcome`, { outcome: "no_show" }, { key: ok }),
      409, "Conflict", { reason: "idempotency_key_reused" });
    expect((await a.get(`${B}/${o2}`)).body).toMatchObject({ outcome: "completed" });
    expectErr(await a.post(`${B}/${idOf(await book("2026-10-26T15:00:00.000Z"))}/outcome`, { outcome: "completed" }),
      409, "Conflict", { reason: "booking_not_started" });
    const run = await started("2026-10-19T07:00:00.000Z", "2026-10-19T08:30:00.000Z");
    expect([(await a.post(`${B}/${run}/outcome`, { outcome: "completed" })).status,
      (await a.post(`${B}/${run}/cancel`, {})).status]).toEqual([200, 200]);
    const dead = (await a.get(`${B}/${run}`)).body;
    expect([dead.status, "outcome" in dead, "outcomeAt" in dead]).toEqual(["cancelled", false, false]);
    expectErr(await a.post(`${B}/${run}/outcome`, { outcome: "completed" }), 409, "Conflict", { reason: "booking_cancelled" });
    const o3 = await started("2026-09-14T13:00:00.000Z", "2026-09-14T14:00:00.000Z");
    for (const body of [{}, { outcome: "unknown" }, { outcome: null }, { outcome: "completed", extra: 1 }, { outcome: "COMPLETED" }])
      expect((await a.post(`${B}/${o3}/outcome`, body)).status).toBe(400);
    expect([(await a.post(`${B}/${o3}/outcome`, { outcome: "completed" }, { key: null })).status,
      (await b.post(`${B}/${o3}/outcome`, { outcome: "completed" })).status,
      (await a.post(`${B}/${randomUUID()}/outcome`, { outcome: "completed" })).status,
      (await call(h.app, "POST", `${B}/${o3}/outcome`, { key: randomUUID(), body: { outcome: "completed" } })).status,
      (await a.post(`${B}/not-an-id/outcome`, { outcome: "completed" })).status, (await b.get(`${B}/${o3}`)).status,
    ]).toEqual([400, 404, 404, 401, 400, 404]);
    const sId = await started("2026-09-14T15:00:00.000Z", "2026-09-14T16:00:00.000Z");
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expect(setBookingOutcomeOutputSchema.parse((await api(h.app, await tokenFor(staff))
      .post(`${B}/${sId}/outcome`, { outcome: "no_show" })).body).result).toMatchObject({ outcome: "no_show" });
  });
});
