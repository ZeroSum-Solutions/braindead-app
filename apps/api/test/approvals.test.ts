// M3b approval and source records over HTTP (approvals.md A-5..A-11, F-4..F-7).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvalOutputSchema, approvalPageSchema, approvalRecordSchema, approvalSummarySchema, approveApprovalResponseSchema,
  bookingRecordSchema, observeSourceOutputSchema, sourceListSchema,} from "@zs/contracts";
import { api, expectErr } from "./api-test-kit.js";
import { contactAndDeal, createApiHarness, NOW, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
let h: ApiHarness; let staff: MemberSetup; let otherStaff: MemberSetup;
beforeAll(async () => {
  h = await createApiHarness();
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
  otherStaff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
});
afterAll(async () => { await h?.close(); });
const at = (mins: number) => new Date(Date.parse(NOW) + mins * 60_000).toISOString();
let hour = 1;
const bookingAction = () => {
  const bookingId = randomUUID();
  return {
    actionType: "booking.create", target: { type: "booking", id: bookingId },
    payload: { bookingId, resourceId: h.a.resourceId, startsAt: at(60 * hour++) },};
};
const requested = async (c: ReturnType<typeof api>) => {
  const action = bookingAction();
  const res = await c.post("/v1/approvals", { action, summary: "Book Ada" });
  expect(res.status).toBe(201);
  return { action, approval: approvalOutputSchema.parse(res.body).result };
};

describe("approval and source routes", () => {
  it("runs approvals (request, approve/replay, reject, revoke, visibility, tenant B, reserved key) & sources", async () => {
    const [a, s, s2, b] = [api(h.app, h.a.token), api(h.app, staff.token), api(h.app, otherStaff.token), api(h.app, h.b.token)];
    const { action, approval } = await requested(s);
    expect(approval).toMatchObject({
      tenantId: h.a.tenantId, actionType: "booking.create", status: "pending", standing: "pending",
      requestedBy: staff.actorId, requestedAt: NOW, expiresAt: at(10_080), executedActionId: null,});
    expectErr(await s.post(`/v1/approvals/${approval.id}/approve`, {}), 403, "Forbidden");
    const key = randomUUID();
    const ap = await a.post(`/v1/approvals/${approval.id}/approve`, { note: "ok" }, { key });
    const body = approveApprovalResponseSchema.parse(ap.body);
    expect(body.approval.result).toMatchObject({ id: approval.id, status: "approved", decidedBy: h.a.actorId, decisionNote: "ok" });
    expect(bookingRecordSchema.parse(body.execution.result))
      .toMatchObject({ id: action.target.id, resourceId: h.a.resourceId, startsAt: action.payload.startsAt, status: "confirmed" });
    expect((await h.database.pool.query("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, action.target.id])).rowCount).toBe(1);
    expect(await a.post(`/v1/approvals/${approval.id}/approve`, { note: "ok" }, { key })).toMatchObject({ status: 200, body: ap.body });
    expect(approvalRecordSchema.parse((await a.get(`/v1/approvals/${approval.id}`)).body).executedActionId).toBe(body.execution.actionId);
    const rej = await requested(s);
    expect(approvalOutputSchema.parse((await a.post(`/v1/approvals/${rej.approval.id}/reject`, { note: "no" })).body).result)
      .toMatchObject({ status: "rejected", decisionNote: "no" });
    expectErr(await a.post(`/v1/approvals/${rej.approval.id}/approve`, {}), 409, "Conflict", { reason: "approval_not_pending" });
    const [mine, theirs] = [await requested(s), await requested(s2)];
    expect(approvalPageSchema.parse((await a.get("/v1/approvals")).body).items.map((i) => i.id))
      .toEqual(expect.arrayContaining([mine.approval.id, theirs.approval.id]));
    const sList = approvalPageSchema.parse((await s.get("/v1/approvals?status=pending")).body).items;
    expect(sList.map((i) => i.id)).toContain(mine.approval.id);
    for (const item of sList) expect(item).toMatchObject({ requestedBy: staff.actorId, status: "pending" });
    expect((await s.get(`/v1/approvals/${mine.approval.id}`)).status).toBe(200);
    expectErr(await s.get(`/v1/approvals/${theirs.approval.id}`), 404, "NotFound");
    const rev = await requested(s);
    expect(approvalOutputSchema.parse((await a.post(`/v1/approvals/${rev.approval.id}/revoke`, { note: "changed plans" })).body).result)
      .toMatchObject({ status: "revoked", standing: "revoked", revokedBy: h.a.actorId, revokeNote: "changed plans" });
    expectErr(await a.post(`/v1/approvals/${rev.approval.id}/revoke`, {}), 409, "Conflict", { reason: "approval_not_revocable" });
    expect([(await b.get(`/v1/approvals/${rev.approval.id}`)).status,
      approvalPageSchema.parse((await b.get("/v1/approvals")).body).items.some((i) => i.id === rev.approval.id)]).toEqual([404, false]);
    const last = await requested(s);
    expectErr(await s.post("/v1/approvals", { action: bookingAction(), summary: "x" }, { key: null }), 400, "ValidationFailed");
    expect((await a.post(`/v1/approvals/${last.approval.id}/approve`, {}, { key: null })).status).toBe(400);
    expectErr(await a.post(`/v1/approvals/${last.approval.id}/approve`, {}, { key: `approval:${last.approval.id}` }),
      400, "ValidationFailed");
    expectErr(await s.post("/v1/crm/contacts", { displayName: "Ada" }, { key: `approval:${last.approval.id}` }), 400, "ValidationFailed");
    expect((await a.post(`/v1/approvals/${last.approval.id}/approve`, {})).status).toBe(200);
    const { contactId } = await contactAndDeal(h, h.a, `${randomUUID()}@example.com`);
    const subject = { type: "contact", id: contactId };
    const r1 = observeSourceOutputSchema.parse((await a.post("/v1/sources", {
      subject, source: "website", sourceRef: "form-1", observedAt: at(-60), freshForMinutes: 30,})).body).result;
    expect(r1).toMatchObject({ applied: true, record: { subject, source: "website", sourceRef: "form-1", revision: 1,
      observedAt: at(-60), freshUntil: at(-30), fresh: false } });
    expect(observeSourceOutputSchema.parse((await a.post("/v1/sources", { subject, source: "website", observedAt: at(-120) })).body).result)
      .toMatchObject({ applied: false, record: { id: r1.record.id, revision: 1, sourceRef: "form-1" } });
    expect(observeSourceOutputSchema.parse((await a.post("/v1/sources", { subject, source: "owner", observedAt: at(-10) })).body).result)
      .toMatchObject({ applied: true, record: { revision: 1, freshUntil: null, fresh: true } });
    expect(sourceListSchema.parse((await s.get(`/v1/sources?subjectType=contact&subjectId=${contactId}`)).body)
      .items.map((i) => [i.source, i.fresh])).toEqual([["owner", true], ["website", false]]);
    const lKey = randomUUID(); const lBody = { subject, source: "website", freshForMinutes: 1 };
    expect((await a.post("/v1/sources", lBody, { key: lKey })).status).toBe(200);
    await h.database.pool.query(`UPDATE actions SET result=jsonb_set(jsonb_set(result,'{record,observedAt}',to_jsonb($3::text)),
         '{record,freshUntil}',to_jsonb($3::text)) WHERE tenant_id=$1 AND idempotency_key=$2`,
      [h.a.tenantId, lKey, "0000-12-31T23:59:02.000Z"]);
    const stored = (await h.database.pool.query("SELECT id,result FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
      [h.a.tenantId, lKey])).rows[0];
    expect(await a.post("/v1/sources", lBody, { key: lKey }))
      .toMatchObject({ status: 200, body: { actionId: stored.id, result: stored.result } });
    expectErr(await s.post("/v1/sources", { subject: { type: "intake_item", id: randomUUID() }, source: "website" }), 403, "Forbidden");
    expectErr(await a.get(`/v1/sources?subjectType=contact&subjectId=${randomUUID()}`), 404, "NotFound");
    const c2 = (await contactAndDeal(h, h.a, `${randomUUID()}@example.com`)).contactId;
    expectErr(await a.post("/v1/sources", { subject: { type: "contact", id: c2 }, source: "website", observedAt: at(1) }),
      400, "ValidationFailed");
    expectErr(await a.post("/v1/sources", {
      subject: { type: "contact", id: c2 }, source: "website", observedAt: "0000-01-01T00:00:00.000Z",}), 400, "ValidationFailed");
    expect([(await h.fixture.service((tx) => tx.query("SELECT 1 FROM source_records WHERE tenant_id=$1 AND subject_id=$2",
      [h.a.tenantId, c2]))).rowCount, (await b.get(`/v1/sources?subjectType=contact&subjectId=${c2}`)).status]).toEqual([0, 404]);
  });

  it("serves the queue: expired requests left out before the page is cut, the count, and names on reads only (A-11, A-17)", async () => {
    const m = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"), c = api(h.app, m.token);
    const count = async (who = c) => approvalSummarySchema.parse((await who.get("/v1/approvals/summary")).body).pending;
    const [before, live, dead] = [await count(api(h.app, h.a.token)), await requested(c), [await requested(c), await requested(c)]];
    expect([live.approval.requester, live.approval.contact]).toEqual([null, null]);
    await h.database.pool.query("UPDATE approvals SET requested_at=$2, expires_at=$3 WHERE id=ANY($1)",
      [dead.map((d) => d.approval.id), at(-1), NOW]);
    await h.database.pool.query("UPDATE approvals SET requested_at=$2 WHERE id=$1", [live.approval.id, at(-60)]);
    const page = approvalPageSchema.parse((await c.get("/v1/approvals?status=pending&limit=1")).body);
    expect([page.items.map((i) => i.id), page.nextCursor, await count(), await count(api(h.app, h.a.token)) - before])
      .toEqual([[live.approval.id], null, 1, 1]);
    expect(page.items[0]!.requester).toMatchObject({ kind: "person", role: "staff", email: expect.stringContaining("@") });
    expect((await h.app.request("/v1/approvals/summary")).status).toBe(401);
  });
});
