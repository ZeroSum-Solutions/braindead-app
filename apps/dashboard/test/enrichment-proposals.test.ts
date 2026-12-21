// Company details & proposals: demo adapter and HTTP client (enrichment.md E-4, E-6, E-7, E-14, E-17).
import { describe, expect, it } from "vitest";
import { contactEnrichmentSchema, enrichmentProposalSchema } from "@zs/contracts";
import { BRENNAN_ID, proposalId, VANDERMEER_ID } from "../src/lib/api/demo/enrichment";
import {
  act, ACTION_ID, approvalRow, conflict, type DemoWithClock, expectCalls, expectFail, expectFails, failure, FB,
  forbidden, httpClient, INVALID, json, makeDemo, mkKeys, NF, notFound, rej, TENANT_ID, uid, ZERO_ID,
} from "./fixture-kit";

const [NOW, key] = [new Date("2026-10-23T10:00:00.000Z"), mkKeys("enrich")];
const proposal = async (api: DemoWithClock, contactId: string, field: string) => {
  const found = (await api.listEnrichmentProposals()).find((i) => i.contactId === contactId && i.field === field);
  if (!found) throw new Error(`no ${field} proposal for ${contactId}`);
  return found;
};
const customer = async (api: DemoWithClock, email: string) =>
  (await api.createOrFindContact({ displayName: "Sam", email, phone: null }, key())).contact.id;

describe("demo adapter: company details & proposals", () => {
  it("handles enrichment requests, idempotency, free-mail/region/403/404, and staff read", async () => {
    const api = makeDemo(NOW), id = await customer(api, "sam@acme.example"), opts = key();
    const first = await api.requestEnrichment(id, opts);
    expect([contactEnrichmentSchema.parse(await api.getContactEnrichment(id)), first, await api.requestEnrichment(id, opts)])
      .toMatchObject([{ profile: null, requests: [first], results: [] },
        { contactId: id, domain: "acme.example", status: "no_match" }, first]);
    await expectFails([
      [api.requestEnrichment(await customer(api, "sam@gmail.com"), key()),
        { kind: "conflict", reason: "enrichment_no_company_domain", message: /no company email address/ }],
      [api.requestEnrichment(await customer(api, "sam@firma.de"), key()), { kind: "conflict", reason: "enrichment_region_blocked" }],
      [api.requestEnrichment(ZERO_ID, key()), FB], [api.getContactEnrichment(ZERO_ID), NF]]);
    api.actAs("staff");
    await expectFail(api.requestEnrichment(id, key()), { ...FB, status: 403 });
    expect((await api.getContactEnrichment(id)).requests).toEqual([first]);
  });

  it("seeds proposals oldest-first, approves/rejects, enforces 403/404/409, and logs/replays", async () => {
    const api = makeDemo(NOW), items = await api.listEnrichmentProposals();
    const dec = (id: string, a: "approve" | "reject", k = key()) => api.decideEnrichmentProposal(id, a, k);
    const enr = (id: string) => api.getContactEnrichment(id);
    items.forEach((i) => enrichmentProposalSchema.parse(i));
    expect(items.map((i) => [i.contactName, i.field, i.currentValue, i.proposedValue])).toEqual([
      ["Celeste Vandermeer", "founded", null, "2009"], ["Celeste Vandermeer", "industry", "Art dealer", "Fine art advisory"],
      ["Celeste Vandermeer", "name", "Vandermeer Gallery", "Vandermeer & Co."], ["Colm Brennan", "employees", null, "12"],
      ["Colm Brennan", "industry", null, "Architecture and interior design"],
      ["Colm Brennan", "linkedin_url", null, "https://www.linkedin.com/company/brennan-studio"],
      ["Colm Brennan", "location", null, "Brooklyn, NY, US"], ["Colm Brennan", "name", null, "Brennan Studio"]]);
    const vRead = contactEnrichmentSchema.parse(await enr(VANDERMEER_ID));
    expect([new Set(items.map((i) => i.approvalId)).size, await makeDemo(NOW).listEnrichmentProposals(),
      items[0], items.find((i) => i.contactId === BRENNAN_ID), vRead.profile, vRead.requests,
      vRead.results.map((r) => r.approvalId), (await enr(BRENNAN_ID)).profile]).toMatchObject([8, items,
      { approvalId: proposalId(3), contactId: VANDERMEER_ID, provider: "treg", callId: "call_demo_vandermeer",
        fetchedAt: "2026-10-23T05:00:00.000Z", expiresAt: "2026-11-22T05:00:00.000Z" },
      { callId: "call_demo_brennan", fetchedAt: "2026-10-23T07:00:00.000Z" },
      { companyName: "Vandermeer Gallery", companyIndustry: "Art dealer", companyFounded: null },
      [{ status: "succeeded", domain: "vandermeer.example" }], [proposalId(1), proposalId(2), proposalId(3)], null]);

    const [founded, name, emp, ind, bName] = await Promise.all([
      proposal(api, VANDERMEER_ID, "founded"), proposal(api, VANDERMEER_ID, "name"),
      proposal(api, BRENNAN_ID, "employees"), proposal(api, VANDERMEER_ID, "industry"), proposal(api, BRENNAN_ID, "name")]);
    await dec(founded.approvalId, "approve"); await dec(name.approvalId, "approve");
    const after = contactEnrichmentSchema.parse(await enr(VANDERMEER_ID));
    await dec(emp.approvalId, "approve");
    await dec(ind.approvalId, "reject");
    expect([after.profile, after.results.find((r) => r.field === "founded")?.approvalId,
      (await api.listEnrichmentProposals()).map((i) => i.approvalId).includes(founded.approvalId),
      (await api.listEnrichmentProposals()).length, (await enr(BRENNAN_ID)).profile,
      (await proposal(api, BRENNAN_ID, "name")).currentValue, (await enr(VANDERMEER_ID)).profile,
      (await api.listEnrichmentProposals()).map((i) => i.approvalId).includes(ind.approvalId)]).toMatchObject([
      { companyName: "Vandermeer & Co.", companyIndustry: "Art dealer", companyFounded: 2009, revision: 3 },
      founded.approvalId, false, 4, { contactId: BRENNAN_ID, companyEmployees: 12, companyName: null, revision: 1 },
      null, { companyIndustry: "Art dealer", revision: 3 }, false]);

    api.actAs("staff");
    await expectFail(dec(bName.approvalId, "approve"), { ...FB, status: 403 });
    api.actAs("owner");
    expect((await api.listEnrichmentProposals()).every((i) => i.status === "pending")).toBe(true);
    await expectFails([[dec(ZERO_ID, "approve"), { ...FB, status: 403 }], [dec("not-an-id", "reject"), NF]]);
    await dec(bName.approvalId, "reject");
    await expectFail(dec(bName.approvalId, "approve"),
      { kind: "conflict", status: 409, reason: "approval_not_pending", message: /already decided/ });

    const logApi = makeDemo(NOW), opts = key();
    const [loc, ln] = [await proposal(logApi, BRENNAN_ID, "location"), await proposal(logApi, BRENNAN_ID, "linkedin_url")];
    await logApi.decideEnrichmentProposal(loc.approvalId, "approve", opts);
    await logApi.decideEnrichmentProposal(loc.approvalId, "approve", opts);
    expect((await logApi.getContactEnrichment(BRENNAN_ID)).profile).toMatchObject({ companyLocation: "Brooklyn, NY, US", revision: 1 });
    await logApi.decideEnrichmentProposal(ln.approvalId, "reject", key());
    await failure(logApi.decideEnrichmentProposal(ln.approvalId, "reject", key()));
    expect(logApi.writeLog().filter((w) => w.operation.startsWith("enrichment.proposal.")).map((w) =>
      [w.operation, w.payload, w.outcome, w.idempotencyKey === opts.idempotencyKey])).toEqual([
      ["enrichment.proposal.approve", { approvalId: loc.approvalId }, "applied", true],
      ["enrichment.proposal.approve", { approvalId: loc.approvalId }, "replayed", true],
      ["enrichment.proposal.reject", { approvalId: ln.approvalId }, "applied", false],
      ["enrichment.proposal.reject", { approvalId: ln.approvalId }, "rejected", false]]);
  });
});

describe("http client: company details & proposals", () => {
  const [CONTACT, REQ, APPROVAL, RESULT] = [10, 20, 30, 40].map((n) => uid(n, "a1b2c3d4-1a3f-4b5c-9d7e")) as string[];
  const record = { id: REQ, contactId: CONTACT, op: "company.enrich", status: "pending", reason: null,
    domain: "acme.example", priceCents: 5, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
  const item = { approvalId: APPROVAL, status: "pending", contactId: CONTACT, contactName: "Sam", resultId: RESULT, field: "industry",
    currentValue: null, proposedValue: "Jewelry", provider: "treg", callId: "call_1", fetchedAt: NOW.toISOString(),
    requestedAt: NOW.toISOString(), expiresAt: "2026-11-22T10:00:00.000Z" };
  const approval = (status: "approved" | "rejected") => act(approvalRow(
    APPROVAL!, "contact.profile.apply", { tenantId: TENANT_ID, type: "contact", id: CONTACT },
    { payload: { contactId: CONTACT, resultId: RESULT }, summary: "Set industry", status, standing: status,
      requestedBy: ACTION_ID, requestedAt: NOW.toISOString(), expiresAt: item.expiresAt,
      decidedBy: ACTION_ID, decidedAt: NOW.toISOString() }));

  it("posts request, reads enrichment/proposals, approves/rejects, and maps errors", async () => {
    const { api, calls } = httpClient([
      json(201, act(record)), json(200, { profile: null, requests: [record], results: [] }), notFound(),
      conflict({ reason: "enrichment_blocked" }), json(200, { items: [item] }), json(200, { items: [{ ...item, field: "phone" }] }),
      json(200, approval("rejected")), json(200, { approval: approval("approved"), execution: act({}) }),
      json(200, approval("approved")), notFound(), conflict({ reason: "approval_not_pending" }), forbidden(),
    ]);
    const dec = (id: string, a: "approve" | "reject", k: string) => api.decideEnrichmentProposal(id, a, { idempotencyKey: k });
    expect([await api.requestEnrichment(CONTACT!, { idempotencyKey: "key-1" }),
      (await api.getContactEnrichment(CONTACT!)).requests.length]).toEqual([record, 1]);
    await rej(api.getContactEnrichment(CONTACT!), NF); await rej(api.getContactEnrichment("not-an-id"), NF);
    await rej(api.requestEnrichment(CONTACT!, { idempotencyKey: "key-2" }), { kind: "conflict", reason: "enrichment_blocked" });
    expect(await api.listEnrichmentProposals()).toEqual([item]);
    await rej(api.listEnrichmentProposals(), INVALID);
    await expect(dec(APPROVAL!, "reject", "key-r")).resolves.toBeUndefined();
    await dec(APPROVAL!, "approve", "key-a");
    await rej(dec(APPROVAL!, "approve", "key-b"), INVALID);
    await rej(dec(APPROVAL!, "approve", "k1"), { ...NF, message: /suggested detail/ });
    await rej(dec("not-an-id", "reject", "k2"), NF);
    await rej(dec(APPROVAL!, "reject", "k3"), { kind: "conflict", reason: "approval_not_pending" });
    await rej(dec(APPROVAL!, "approve", "k4"), FB);
    expectCalls([0, 1, 4, 6, 7].map((i) => calls[i]!), [
      ["POST", "/api/v1/enrichment/requests", { key: "key-1", body: { op: "company.enrich", contactId: CONTACT } }],
      ["GET", `/api/v1/contacts/${CONTACT}/enrichment`], ["GET", "/api/v1/enrichment/proposals"],
      ["POST", `/api/v1/approvals/${APPROVAL}/reject`, { key: "key-r", body: {} }],
      ["POST", `/api/v1/approvals/${APPROVAL}/approve`, { key: "key-a" }]]);
    expect(calls).toHaveLength(12);
  });
});
