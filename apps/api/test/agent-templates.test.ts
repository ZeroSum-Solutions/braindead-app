// agents.md G-19, G-20 and approvals.md A-15 over HTTP as zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentKindStatusSchema, approvalRecordSchema, approveApprovalResponseSchema, templateStateSchema, templateSuggestionSchema,
} from "@zs/contracts";
import { createLocalStubSessionCheck, modelForLane } from "@zs/core";
import { createApp, createHs256Verifier, type App } from "../src/app.js";
import { api, expectErr, tokenOf } from "./api-test-kit.js";
import {
  call, createApiHarness, KEY_SECRET, NOW, ORIGIN, provisionPage, PUBLIC_BASE_URL, SECRET,
  signedInMember, type ApiHarness, type MemberSetup,} from "./helpers.js";
const testClock = { now: () => new Date(Date.parse(NOW)) };
const KIND = "appointment_reminder";
const VARS = ["booking_link", "booking_start_local", "business_name", "customer_first_name"];
const BODY = "Hi {customer_first_name}, see you {booking_start_local} at {business_name}. Change it: {booking_link}";
const ROUTES = [["GET", "/template", undefined],
  ["POST", "/template/revisions", { expectedRevision: 0, channel: "email", subject: "S", body: BODY, timingHours: 24 }],
  ["POST", "/template/approve", { revision: 1, contentDigest: "0".repeat(64) }],
  ["POST", "/template-suggestion", { channel: "email" }], ["POST", "/runs", {}],] as const;
let h: ApiHarness; let linkedApp: App; let staff: MemberSetup;
beforeAll(async () => {
  h = await createApiHarness({ clock: testClock });
  linkedApp = createApp({
    verifier: createHs256Verifier(SECRET, { clock: testClock }), sessionCheck: createLocalStubSessionCheck(h.database.db, testClock),
    clock: testClock, db: h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    publicIntake: { keySecrets: { current: KEY_SECRET }, publicBaseUrl: PUBLIC_BASE_URL },
    templated: { maxCandidatesPerRun: 20, suggestion: { model: modelForLane("no_personal_data", { provider: "fake" }) } },});
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
});
afterAll(async () => { await h?.close(); });
const ag = async (m: MemberSetup, app: App = h.app) => api(app, await tokenOf(m, testClock), "/v1/agents");
const rev = (expectedRevision: number, over: Record<string, unknown> = {}) =>
  ({ expectedRevision, channel: "email", subject: "A note from {business_name}", body: BODY, timingHours: 24, ...over });
const tpl = async (m: MemberSetup = h.a) => templateStateSchema.parse((await (await ag(m)).get(`/${KIND}/template`)).body);
async function booked(hour: number) {
  const a = api(h.app, await tokenOf(h.a, testClock));
  const startsAt = new Date(Date.parse(NOW) + (hour - 8) * 3_600_000).toISOString();
  const bId = (await a.post("/v1/booking/bookings", { resourceId: h.a.resourceId, startsAt })).body.result.id as string;
  const cId = (await a.post("/v1/crm/contacts", {
    displayName: "Ana Ruiz", email: `ana.${randomUUID().slice(0, 8)}@haldenrowe.example`,})).body.result.contact.id as string;
  expect((await a.post(`/v1/booking/bookings/${bId}/contact/link`, { contactId: cId, expectedRevision: 0 })).status).toBe(200);
  return bId;
}

describe("templates over HTTP (G-19, A-15)", () => {
  it("walks lifecycle, validation, staff 403, approve/send replay, supersede, bad kinds, tenant isolation & suggestions", async () => {
    const [a, al, sl, b, bl] = [
      await ag(h.a), await ag(h.a, linkedApp), await ag(staff, linkedApp), await ag(h.b), await ag(h.b, linkedApp),];
    expect(await tpl()).toMatchObject({ agentKind: KIND, purpose: "transactional", currentRevision: 0, revisions: [], variables: VARS });
    const c1 = await a.post(`/${KIND}/template/revisions`, rev(0));
    expect([c1.status, templateStateSchema.parse(c1.body).currentRevision]).toEqual([201, 1]);
    const st1 = await tpl(); const top1 = st1.revisions[0]!;
    expect(top1).toMatchObject({
      revision: 1, current: true, approved: false, standing: null, channel: "email", purpose: "transactional",
      subject: "A note from {business_name}", body: BODY, timingHours: 24, createdBy: h.a.actorId,});
    expect(top1.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    expectErr(await a.post(`/${KIND}/template/revisions`, rev(1, { body: "Review: {review_link}" })), 400, "ValidationFailed");
    expectErr(await a.post(`/${KIND}/template/revisions`, rev(1, { body: "Hi {first_name}" })), 400, "ValidationFailed");
    expectErr(await a.post(`/${KIND}/template/revisions`, rev(0)), 409, "Conflict", { reason: "stale_revision" });
    expect([(await a.post(`/${KIND}/template/revisions`, { ...rev(1), surprise: true })).status,
      (await a.post(`/${KIND}/template/revisions`, rev(1), { key: null })).status,
      (await a.post(`/${KIND}/template/revisions`, rev(1), { key: `agent:${randomUUID()}` })).status, (await tpl()).currentRevision,
    ]).toEqual([400, 400, 400, 1]);
    for (const [m, p, body] of [["GET", "/template", undefined], ["POST", "/template/revisions", rev(1)],
      ["POST", "/template/approve", { revision: 1, contentDigest: top1.contentDigest }],
      ["POST", "/runs", {}], ["POST", "/template-suggestion", { channel: "email" }],
    ] as const) expectErr(await sl.req(m, `/${KIND}${p}`, body ? { body } : {}), 403, "Forbidden");
    expect(await tpl()).toEqual(st1);
    const b1 = await booked(10); const cfg = agentKindStatusSchema.parse((await a.get(`/${KIND}`)).body);
    expect((await a.put(`/${KIND}/settings`, {
      ...cfg.settings, enabled: true, quietStartMinute: 0, quietEndMinute: 0, timeZone: "UTC", expectedRevision: cfg.revision,
    })).status).toBe(200);
    const skipped = await al.post(`/${KIND}/runs`, {});
    expect([skipped.status, skipped.body.status, skipped.body.requestedBy]).toEqual([201, "completed", h.a.actorId]);
    expect(skipped.body.decisions).toEqual([expect.objectContaining({
      subjectId: b1, outcome: "skipped", reason: "template_not_approved", messageId: null,})]);
    const apBody = { revision: 1, contentDigest: top1.contentDigest }; const ak = randomUUID();
    expectErr(await a.post(`/${KIND}/template/approve`, { revision: 1, contentDigest: "0".repeat(64) }),
      409, "Conflict", { reason: "template_changed" });
    expect([(await a.post(`/${KIND}/template/approve`, { revision: 99, contentDigest: top1.contentDigest })).status,
      (await a.post(`/${KIND}/template/approve`, { revision: 1 })).status]).toEqual([404, 400]);
    const ap = approveApprovalResponseSchema.parse((await a.post(`/${KIND}/template/approve`, apBody, { key: ak })).body);
    const apId = ap.approval.result.id;
    expect(ap.approval.result).toMatchObject({ actionType: "template.standing.grant", status: "approved" });
    expect(ap.execution.result).toMatchObject({ standingApprovalId: apId });
    expect(approveApprovalResponseSchema.parse((await a.post(`/${KIND}/template/approve`, apBody, { key: ak })).body)
      .approval.result.id).toBe(apId);
    expect((await tpl()).revisions[0]).toMatchObject({ approved: true, standing: { approvalId: apId, standing: "approved", sends: 0 } });
    expectErr(await a.post(`/${KIND}/runs`, {}), 409, "Conflict", { reason: "booking_link_unconfigured" });
    await provisionPage(h, h.a); const rk = randomUUID();
    const ran = await al.post(`/${KIND}/runs`, {}, { key: rk });
    expect(ran.body.decisions).toEqual([expect.objectContaining({
      subjectId: b1, outcome: "queued", reason: null, approvalId: apId, messageId: expect.any(String),})]);
    const sent = await h.fixture.service((tx) => tx.query<{ payload: { body: string; purpose: string } }>(
      "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2",
      [h.a.tenantId, ran.body.decisions[0].messageId]));
    expect([sent.rows.length, sent.rows[0]!.payload.purpose, sent.rows[0]!.payload.body.includes(`Change it: ${PUBLIC_BASE_URL}`),
      /[{}]/.test(sent.rows[0]!.payload.body)]).toEqual([1, "transactional", true, false]);
    expect([(await al.post(`/${KIND}/runs`, {}, { key: rk })).body, (await al.post(`/${KIND}/runs`, {})).body.decisions,
      (await tpl()).revisions[0]!.standing!.sends]).toEqual([ran.body, [], 1]);
    const r2Key = randomUUID(); const r2Body = rev(1, { body: "See you {booking_start_local}, {customer_first_name}. {booking_link}" });
    expect((await a.post(`/${KIND}/template/revisions`, r2Body, { key: r2Key })).status).toBe(201);
    expect(templateStateSchema.parse((await a.post(`/${KIND}/template/revisions`, r2Body, { key: r2Key })).body).currentRevision).toBe(2);
    expect((await tpl()).revisions.map((r) => [r.revision, r.current, r.approved])).toEqual([[2, true, false], [1, false, false]]);
    expect(approvalRecordSchema.parse((await call(h.app, "GET", `/v1/approvals/${apId}`, { token: await tokenOf(h.a, testClock) })).body))
      .toMatchObject({ status: "revoked", revokeNote: "superseded" });
    expectErr(await a.post(`/${KIND}/template/approve`, apBody), 409, "Conflict", { reason: "template_superseded" });
    const b2 = await booked(11);
    expect((await al.post(`/${KIND}/runs`, {})).body.decisions)
      .toEqual([expect.objectContaining({ subjectId: b2, outcome: "skipped", reason: "template_not_approved" })]);
    for (const kind of ["inquiry_followup", "document_intake", "nope"])
      for (const [m, p, body] of ROUTES) expectErr(await al.req(m, `/${kind}${p}`, body ? { body } : {}), 404, "NotFound");
    const [stA, stB] = [await tpl(), await tpl(h.b)];
    expect([stB.currentRevision, stB.revisions, stB.templateId === stA.templateId,
      (await b.post(`/${KIND}/template/approve`, { revision: 2, contentDigest: stA.revisions[0]!.contentDigest })).status,
      (await bl.post(`/${KIND}/runs`, {})).body.decisions]).toEqual([0, [], false, 404, []]);
    expect([await tpl(), (await tpl()).revisions[0]!.approved]).toEqual([stA, false]);
    expectErr(await a.post(`/${KIND}/template-suggestion`, { channel: "email" }), 404, "NotFound");
    const sug = templateSuggestionSchema.parse((await al.post(`/${KIND}/template-suggestion`, { channel: "email" })).body);
    expect([sug.agentKind, sug.channel, sug.costWarning, sug.body.length > 0 && sug.costSpentMicros > 0 && sug.variables.length > 0])
      .toEqual([KIND, "email", false, true]);
    for (const v of sug.variables) expect(VARS).toContain(v);
    expect(templateSuggestionSchema.parse((await al.post(`/${KIND}/template-suggestion`, { channel: "sms" })).body))
      .toMatchObject({ agentKind: KIND, channel: "sms", subject: null });
    expect((await al.post(`/${KIND}/template-suggestion`, { channel: "fax" })).status).toBe(400);
    for (const [m, p] of ROUTES)
      expect((await call(linkedApp, m, `/v1/agents/${KIND}${p}`, m === "GET" ? {} : { body: {}, key: randomUUID() })).status).toBe(401);
  });
});
