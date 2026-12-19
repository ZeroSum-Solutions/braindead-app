// enrichment.md E-4, E-6, E-7, E-17, A-7: HTTP auth, owner vs staff, proposals, and tenant isolation.
import { randomUUID } from "node:crypto";
import { creditWallet, enrichmentActorId } from "@zs/core";
import { contactEnrichmentSchema, enrichmentProposalListSchema, enrichmentRequestRecordSchema } from "@zs/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import { call, createApiHarness, NOW, signedInMember, type MemberSetup } from "./helpers.js";
import { errOf, expectErr, useApi } from "./helpers-t09.js";

const api = useApi({ enrichment: { provider: "fake", archiveConfirmedOff: true } });
let [staff, serial] = [null as unknown as MemberSetup, 0];
beforeAll(async () => {
  staff = await signedInMember(api.h.database, api.h.fixture, api.h.a.tenantId, "staff");
  await api.h.fixture.service((tx) => creditWallet(tx, { tenantId: api.h.a.tenantId, ledgerId: randomUUID(), amount: 1_000,
    idempotencyKey: `credit:${randomUUID()}`, now: new Date(NOW) }));
});
const contact = async (tid: string, email: string | null = null, name: string | null = "Sam Buyer") => {
  const id = randomUUID(); serial += 1;
  await api.h.fixture.service((tx) => tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,"
    + "created_at,updated_at) VALUES ($1,$2,$6,$3,$4,$5,$5)",
  [tid, id, email ?? `sam${serial}@acme.example`, `+1415556${String(serial).padStart(4, "0")}`, NOW, name])); return id;
};
const proposals = async (tid: string, cid: string, fields: Record<string, string>,
  { at = NOW, expires = "2026-11-18T08:00:00.000Z" } = {}) => {
  const rid = randomUUID();
  await api.h.fixture.service(async (tx) => {
    await tx.query("INSERT INTO enrichment_requests (tenant_id,id,contact_id,domain,price_cents,status,next_attempt_at,created_at,"
      + "updated_at) VALUES ($1,$2,$3,'acme.example',5,'succeeded',$4,$4,$4)", [tid, rid, cid, at]);
    for (const [f, v] of Object.entries(fields)) {
      const [aid, resId] = [randomUUID(), randomUUID()];
      await tx.query("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,"
        + "expires_at) VALUES ($1,$2,'contact.profile.apply','contact',$3,$4,$5,$6,$7,$8)",
      [tid, aid, cid, JSON.stringify({ contactId: cid, resultId: resId }), `Save the company ${f}`, enrichmentActorId(tid), at, expires]);
      await tx.query("INSERT INTO enrichment_results (tenant_id,id,request_id,contact_id,field,value,provider,treg_call_id,approval_id,"
        + "fetched_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,'fake','call_1',$7,$8,$9)", [tid, resId, rid, cid, f, v, aid, at, expires]);
    }
  });
};
const listP = async (t: string) => {
  const r = await call(api.h.app, "GET", "/v1/enrichment/proposals", { token: t });
  expect(r.status).toBe(200); return enrichmentProposalListSchema.parse(r.body).items;
};
const decide = (id: string, a: "approve" | "reject", t: string) =>
  call(api.h.app, "POST", `/v1/approvals/${id}/${a}`, { token: t, key: randomUUID(), body: {} });
const readC = async (cid: string, t = api.h.a.token) =>
  contactEnrichmentSchema.parse((await call(api.h.app, "GET", `/v1/contacts/${cid}/enrichment`, { token: t })).body);
const post = (p: string, t?: string, body?: unknown, key: string = randomUUID()) =>
  call(api.h.app, "POST", p, { ...(t ? { token: t } : {}), key, body });
const enrReq = (t: string | undefined, cid: string, key?: string) =>
  post("/v1/enrichment/requests", t, { op: "company.enrich", contactId: cid }, key);
describe("enrichment routes, proposals and disabled state", () => {
  it("enforces auth, owner/staff roles, replay, blocked contacts, and two-tenant isolation", async () => {
    const { app, a, b, fixture } = api.h; const cid = await contact(a.tenantId); const key = randomUUID();
    expect((await enrReq(undefined, randomUUID())).status).toBe(401);
    const first = await enrReq(a.token, cid, key); const rec = enrichmentRequestRecordSchema.parse(first.body.result ?? first.body);
    const rp = await enrReq(a.token, cid, key);
    const getR = await call(app, "GET", `/v1/enrichment/requests/${rec.id}`, { token: a.token });
    expect([first.status, rec.contactId, rec.status, enrichmentRequestRecordSchema.parse(rp.body.result ?? rp.body).id, getR.status])
      .toEqual([201, cid, "pending", rec.id, 200]);
    const c2 = await contact(a.tenantId);
    expect([(await enrReq(staff.token, c2)).status, (await readC(c2, staff.token)).requests,
      (await post(`/v1/contacts/${c2}/enrichment/block`, staff.token, { reason: "asked us not to" })).status,
      (await post(`/v1/contacts/${c2}/enrichment/unblock`, staff.token)).status,
      (await post(`/v1/contacts/${c2}/enrichment/unblock`, a.token)).status]).toEqual([403, [], 200, 403, 200]);
    const c3 = await contact(a.tenantId); await post(`/v1/contacts/${c3}/enrichment/block`, a.token, { reason: "no" });
    const blk = await enrReq(a.token, c3);
    expect([blk.status >= 400, errOf(blk).details]).toMatchObject([true, { reason: "enrichment_blocked" }]);
    for (const p of [`/v1/enrichment/requests/${rec.id}`, `/v1/contacts/${cid}/enrichment`])
      expectErr(await call(app, "GET", p, { token: b.token }), 404, "NotFound");
    const unk = randomUUID();
    for (const [p, u, bd] of [[`/v1/contacts/${cid}/region`, `/v1/contacts/${unk}/region`, undefined],
      [`/v1/contacts/${cid}/enrichment/block`, `/v1/contacts/${unk}/enrichment/block`, { reason: "x" }]] as const)
      expect([(await post(p, b.token, bd)).status, (await post(u, b.token, bd)).status], p).toEqual([403, 403]);
    expect([(await enrReq(b.token, cid)).status,
      (await fixture.service((tx) => tx.query("SELECT count(*)::int AS n FROM enrichment_requests WHERE tenant_id=$1",
        [b.tenantId]))).rows[0].n]).toEqual([403, 0]);
  });
  it("handles proposals, A-7 retry, expiry, nameless contact, tenant isolation, and off state", async () => {
    const { app, a, b, fixture } = api.h; expect((await call(app, "GET", "/v1/enrichment/proposals")).status).toBe(401);
    const cid = await contact(a.tenantId);
    await fixture.service((tx) => tx.query("INSERT INTO crm_contact_profile (tenant_id,contact_id,company_name,updated_at)"
      + " VALUES ($1,$2,'Acme Old',$3)", [a.tenantId, cid, NOW]));
    await proposals(a.tenantId, cid, { name: "Acme Widgets", employees: "40", industry: "Hardware" });
    const byC = async (t: string) => (await listP(t)).filter((p) => p.contactId === cid);
    const [mine, sc] = [await byC(a.token), await byC(staff.token)];
    expect([mine.map((p) => [p.field, p.currentValue, p.proposedValue]).sort(), sc.length, mine[0]]).toMatchObject([
      [["employees", null, "40"], ["industry", null, "Hardware"], ["name", "Acme Old", "Acme Widgets"]], 3,
      { contactName: "Sam Buyer", provider: "fake", callId: "call_1" },
    ]);
    const [nm, ind] = [mine.find((p) => p.field === "name")!, mine.find((p) => p.field === "industry")!];
    expect([(await decide(nm.approvalId, "approve", staff.token)).status, (await decide(nm.approvalId, "approve", a.token)).status,
      (await decide(ind.approvalId, "reject", a.token)).status]).toEqual([403, 200, 200]);
    expect([(await listP(a.token)).filter((p) => p.contactId === cid).map((p) => p.field), (await readC(cid)).profile])
      .toMatchObject([["employees"], { companyName: "Acme Widgets", companyIndustry: null, companyEmployees: null }]);
    const [nameless, expired] = [await contact(a.tenantId, null, null), await contact(a.tenantId)];
    await proposals(a.tenantId, nameless, { name: "Nameless Co" });
    await proposals(a.tenantId, expired, { name: "Gone Co" }, { at: "2026-10-12T08:00:00.000Z", expires: "2026-10-19T07:59:00.000Z" });
    expect([(await listP(a.token)).filter((p) => p.contactId === nameless), (await listP(a.token)).filter((p) => p.contactId === expired)])
      .toMatchObject([[{ contactName: null, proposedValue: "Nameless Co", status: "pending" }], []]);
    const cR = await contact(a.tenantId); await proposals(a.tenantId, cR, { industry: "Robotics" });
    const [pend] = (await listP(a.token)).filter((p) => p.contactId === cR);
    await post(`/v1/contacts/${cR}/enrichment/block`, staff.token, { reason: "asked us not to" });
    expect(errOf(await decide(pend!.approvalId, "approve", a.token)).details).toMatchObject({ reason: "enrichment_blocked" });
    expect([(await listP(a.token)).filter((p) => p.contactId === cR), (await listP(staff.token)).some((p) => p.contactId === cR)])
      .toMatchObject([[{ approvalId: pend!.approvalId, status: "approved" }], false]);
    await post(`/v1/contacts/${cR}/enrichment/unblock`, a.token);
    expect([(await decide(pend!.approvalId, "approve", a.token)).status, (await listP(a.token)).some((p) => p.contactId === cR),
      (await readC(cR)).profile]).toMatchObject([200, false, { companyIndustry: "Robotics" }]);
    const cB = await contact(a.tenantId); await proposals(a.tenantId, cB, { domain: "acme.example" });
    const theirs = (await listP(a.token)).find((p) => p.contactId === cB)!;
    expect((await listP(b.token)).some((p) => p.contactId === cB)).toBe(false);
    for (const d of ["approve", "reject"] as const) {
      const [f, u] = [await decide(theirs.approvalId, d, b.token), await decide(randomUUID(), d, b.token)];
      expect([f.status, f.body, f.status >= 400], d).toEqual([u.status, u.body, true]);
    }
    expect((await listP(a.token)).some((p) => p.approvalId === theirs.approvalId)).toBe(true);
    const off = await createApiHarness();
    try {
      const oc = randomUUID();
      await off.fixture.service((tx) => tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,"
        + "created_at,updated_at) VALUES ($1,$2,'Sam','sam@acme.example','+14155550199',$3,$3)", [off.a.tenantId, oc, NOW]));
      expect(errOf(await call(off.app, "POST", "/v1/enrichment/requests", { token: off.a.token, key: randomUUID(),
        body: { op: "company.enrich", contactId: oc } })).details).toMatchObject({ reason: "enrichment_unavailable" });
    } finally { await off.close(); }
  }, 30_000);
});
