import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  contactPageSchema, createOrFindContactOutputSchema, dealPageSchema, moveDealStageOutputSchema,
  pipelineSummarySchema, setDealDetailsOutputSchema, stageOutputSchema,
} from "@zs/contracts";
import { call, contactAndDeal, NOW, signedInMember } from "./helpers.js";
import { errOf, expectErr, expectReplay, useApi } from "./helpers-t09.js";
const api = useApi();
const post = (p: string, b: unknown, t = api.h.a.token, k: string = randomUUID()) =>
  call(api.h.app, "POST", `/v1/crm${p}`, { token: t, key: k, body: b });
const get = (p: string, t = api.h.a.token) => call(api.h.app, "GET", `/v1/crm${p}`, { token: t });
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
const ownPipeline = async (name: string) => {
  const [pid, s0, s1] = [randomUUID(), randomUUID(), randomUUID()];
  await api.h.database.pool.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3)", [api.h.a.tenantId, pid, name]);
  await api.h.database.pool.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome)"
    + " VALUES ($1,$2,$3,'Received',0,'open'),($1,$4,$3,'Done',1,'won')", [api.h.a.tenantId, s0, pid, s1]);
  return { pid, s0, s1 };
};
describe("contacts, deals, details and pipeline stages (H-1, H-2, C-25..C-33)", () => {
  it("dedupes/replays contacts (incl. legacy pre-year-0001), validates consent/identity, and pages", async () => {
    const f = await post("/contacts", { displayName: "Maren", email: "Maren@Example.com" });
    const s = await post("/contacts", { email: "maren@example.com", phone: "+12025550101" });
    expect([f.status, s.status, createOrFindContactOutputSchema.parse(s.body).result]).toMatchObject([201, 200,
      { created: false, contact: { id: createOrFindContactOutputSchema.parse(f.body).result.contact.id, phone: "+12025550101" } }]);
    const [ck, mk, body] = [randomUUID(), randomUUID(), { displayName: "Replay", email: "replay@example.com" }];
    await expectReplay(() => post("/contacts", body, api.h.a.token, ck), 201);
    await expectReplay(() => post("/contacts", body, api.h.a.token, mk), 200);
    const [lk, lb] = [randomUUID(), { email: `legacy.${randomUUID().slice(0, 8)}@example.com`,
      consent: { email: { status: "granted", source: "owner", recordedAt: "0001-01-01T00:00:00.000Z" }, sms: null } }];
    expect((await post("/contacts", lb, api.h.a.token, lk)).status).toBe(201);
    await api.h.database.pool.query(
      "UPDATE actions SET result=jsonb_set(jsonb_set(result,'{contact,consent,email,recordedAt}',to_jsonb($3::text)),"
      + "'{contact,createdAt}',to_jsonb($3::text)) WHERE tenant_id=$1 AND idempotency_key=$2",
      [api.h.a.tenantId, lk, "0000-12-31T23:59:02.000Z"]);
    const st = (await api.h.database.pool.query("SELECT id,result FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
      [api.h.a.tenantId, lk])).rows[0];
    const rep = await post("/contacts", lb, api.h.a.token, lk);
    expect([rep.status, rep.body]).toEqual([201, { actionId: st.id, result: st.result }]);
    const cnt = () => api.h.fixture.service(async (tx) => (await tx.query(
      "SELECT (SELECT count(*) FROM actions WHERE tenant_id=$1)+(SELECT count(*) FROM crm_contacts WHERE tenant_id=$1) AS n",
      [api.h.a.tenantId])).rows[0].n);
    const before = await cnt();
    for (const recordedAt of ["0000-01-01T00:00:00.000Z", "0000-02-29T12:34:56.789Z"])
      expectErr(await post("/contacts", { email: "y0@example.com",
        consent: { email: { status: "granted", source: "owner", recordedAt }, sms: null } }), 400, "ValidationFailed");
    expect(await cnt()).toBe(before);
    expectErr(await post("/contacts", { displayName: "X" }), 400, "ValidationFailed");
    await post("/contacts", { phone: "+12025550199" });
    const pg = contactPageSchema.parse((await get("/contacts?limit=1")).body);
    expect([pg.items.length, pg.nextOffset, (await get("/contacts?limit=0")).status]).toEqual([1, 1, 400]);
  });
  it("handles deal moves (H-2), deal replay/details (H-1), listings, staff, tenant denial, validation", async () => {
    const { a: ha, b: hb } = api.h;
    const { contactId, dealId } = await contactAndDeal(api.h, ha, "move@example.com");
    const mv = { pipelineId: ha.pipelineId, stageId: ha.stages[1], expectedRevision: 1 };
    const listed = async () => dealPageSchema.parse((await get(`/deals?contactId=${contactId}`)).body).items.find((d) => d.id === dealId)!;
    const moved = await post(`/deals/${dealId}/stage`, mv);
    expect([moved.status, moveDealStageOutputSchema.parse(moved.body).result.revision, await listed()])
      .toMatchObject([200, 2, { stageId: ha.stages[1], revision: 2, wonAt: NOW }]);
    expectErr(await post(`/deals/${dealId}/stage`, { ...mv, stageId: ha.stages[0] }), 409, "Conflict",
      { reason: "stale_revision", currentRevision: 2 });
    expect((await post(`/deals/${dealId}/stage`, { ...mv, stageId: ha.stages[0], expectedRevision: 2 })).status).toBe(200);
    expect([await listed(), (await post("/deals/nope/stage", mv)).status])
      .toMatchObject([{ stageId: ha.stages[0], revision: 3, wonAt: null }, 400]);
    const [dk, dBody] = [randomUUID(), { contactId, pipelineId: ha.pipelineId, stageId: ha.stages[0], title: "R" }];
    await expectReplay(() => post("/deals", dBody, ha.token, dk), 201);
    expect([dealPageSchema.parse((await get(`/deals?pipelineId=${ha.pipelineId}`)).body).items.find((d) => d.id === dealId),
      (await get("/pipelines")).body.items.map((x: unknown) => pipelineSummarySchema.parse(x))]).toEqual([
      { id: dealId, tenantId: ha.tenantId, contactId, pipelineId: ha.pipelineId, stageId: ha.stages[0], title: "Ring",
        revision: 3, createdAt: NOW, updatedAt: NOW, value: null, leadSource: null, wonAt: null },
      [{ id: ha.pipelineId, name: "Sales", archivedStages: [], stages: [
        { id: ha.stages[0], name: "New", position: 0, outcome: "open" }, { id: ha.stages[1], name: "Won", position: 1, outcome: "won" }] }],
    ]);
    const setD = (id: string, b: unknown, t = ha.token, k: string = randomUUID()) => post(`/deals/${id}/details`, b, t, k);
    const [key, body] = [randomUUID(), { expectedRevision: 3, value: usd(125000), leadSource: "website" }];
    const res = setDealDetailsOutputSchema.parse((await expectReplay(() => setD(dealId, body, ha.token, key), 200)).body).result;
    expect(res).toMatchObject({ id: dealId, revision: 4, updatedAt: NOW, value: usd(125000), leadSource: "website", wonAt: null });
    expectErr(await setD(dealId, { ...body, leadSource: "phone" }, ha.token, key), 409, "Conflict", { reason: "idempotency_key_reused" });
    expectErr(await setD(dealId, { expectedRevision: 3, value: usd(9000), leadSource: "referral" }), 409, "Conflict",
      { reason: "stale_revision", currentRevision: 4 });
    expect(errOf(await post(`/deals/${dealId}/stage`, { pipelineId: ha.pipelineId, stageId: ha.stages[1], expectedRevision: 3 })).details)
      .toEqual({ reason: "stale_revision", currentRevision: 4 });
    expect(setDealDetailsOutputSchema.parse((await setD(dealId, { expectedRevision: 4, value: null, leadSource: null })).body).result)
      .toMatchObject({ revision: 5, value: null, leadSource: null });
    const staff = await signedInMember(api.h.database, api.h.fixture, ha.tenantId, "staff");
    expect((await setD(dealId, { expectedRevision: 5, value: usd(100), leadSource: "phone" }, staff.token)).status).toBe(200);
    expectErr(await setD(dealId, { expectedRevision: 6, value: usd(1), leadSource: "ads" }, hb.token), 403, "Forbidden");
    for (const b of [{ expectedRevision: 6, value: { amountMinor: 1, currency: "usd" }, leadSource: null },
      { expectedRevision: 6, value: { amountMinor: -1, currency: "USD" }, leadSource: null },
      { expectedRevision: 6, value: null, leadSource: "billboard" }, { expectedRevision: 6, value: null }])
      expectErr(await setD(dealId, b), 400, "ValidationFailed");
    expect([(await setD("nope", { expectedRevision: 6, value: null, leadSource: null })).status,
      (await call(api.h.app, "POST", `/v1/crm/deals/${dealId}/details`, { token: ha.token,
        body: { expectedRevision: 6, value: null, leadSource: null } })).status]).toEqual([400, 400]);
  });
  it("edits pipeline stages (C-25..C-33) with conflict, deal-move, last_stage, staff, validation, tenant checks", async () => {
    const { a: ha, b: hb } = api.h; const [{ pid, s0, s1 }, st] = [await ownPipeline("Repairs"),
      (r: { body: unknown }) => stageOutputSchema.parse(r.body).result];
    const added = await post(`/pipelines/${pid}/stages`, { name: "  Quote sent " }); const quote = st(added).stages[2]!.id;
    expect([added.status, st(added).stages.map((s) => [s.name, s.position, s.outcome])])
      .toEqual([201, [["Received", 0, "open"], ["Done", 1, "won"], ["Quote sent", 2, "open"]]]);
    expect([st(await post(`/stages/${quote}/rename`, { name: "Quote" })).stages[2]!.name,
      st(await post(`/pipelines/${pid}/stages/order`, { stageIds: [quote, s0, s1] })).stages.map((s) => s.id)])
      .toEqual(["Quote", [quote, s0, s1]]);
    const arch = st(await post(`/stages/${quote}/archive`, {}));
    expect([arch.archivedStages.map((s) => s.name), arch.stages.map((s) => s.id),
      st(await post(`/stages/${quote}/restore`, {})).archivedStages]).toEqual([["Quote"], [s0, s1], []]);
    const key = randomUUID();
    await expectReplay(() => post(`/pipelines/${pid}/stages`, { name: "Wait" }, ha.token, key), 201);
    expect((await post(`/pipelines/${pid}/stages`, { name: "Other" }, ha.token, key)).status).toBe(409);
    expectErr(await post(`/pipelines/${pid}/stages`, { name: "received" }), 409, "Conflict", { reason: "name_in_use" });
    expectErr(await post(`/pipelines/${pid}/stages/order`, { stageIds: [s1, s0] }), 409, "Conflict", { reason: "stage_set_changed" });
    const p2 = await ownPipeline("Moves");
    const cid = (await post("/contacts", { displayName: "Owner", email: `st.${randomUUID().slice(0, 8)}@example.com` }))
      .body.result.contact.id as string;
    expect((await post("/deals", { contactId: cid, pipelineId: p2.pid, stageId: p2.s0, title: "Repair" })).status).toBe(201);
    expectErr(await post(`/stages/${p2.s0}/archive`, {}), 409, "Conflict", { reason: "stage_has_deals", dealCount: 1 });
    expect([(await post(`/stages/${p2.s0}/archive`, { moveDealsTo: p2.s1 })).status,
      dealPageSchema.parse((await get(`/deals?pipelineId=${p2.pid}`)).body).items.map((d) => [d.stageId, d.revision])])
      .toEqual([200, [[p2.s1, 2]]]);
    expectErr(await post(`/stages/${p2.s1}/archive`, { moveDealsTo: null }), 409, "Conflict", { reason: "last_stage" });
    expectErr(await post("/deals", { contactId: cid, pipelineId: p2.pid, stageId: p2.s0, title: "Late" }), 409, "Conflict",
      { reason: "stage_archived" });
    const staff = await signedInMember(api.h.database, api.h.fixture, ha.tenantId, "staff");
    expect([(await post(`/pipelines/${pid}/stages`, { name: "By staff" }, staff.token)).status,
      (await call(api.h.app, "POST", `/v1/crm/pipelines/${pid}/stages`, { token: ha.token, body: { name: "x" } })).status])
      .toEqual([201, 400]);
    for (const [p, b] of [[`/pipelines/${pid}/stages`, { name: "   " }],
      [`/pipelines/${pid}/stages`, { name: "x", outcome: "maybe" }], ["/stages/not-a-uuid/rename", { name: "x" }]] as const)
      expect((await post(p, b)).status).toBe(400);
    for (const [p, b] of [[`/pipelines/${pid}/stages`, { name: "Intruder" }],
      [`/stages/${s0}/rename`, { name: "Intruder" }], [`/stages/${s0}/archive`, {}]] as const)
      expect((await post(p, b, hb.token)).status).toBe(403);
  });
});
