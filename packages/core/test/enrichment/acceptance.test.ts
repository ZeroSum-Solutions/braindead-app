// enrichment.md acceptance: fake adapter + local Postgres via member session, worker and approval path.
import { randomUUID } from "node:crypto";
import type { MemberRole } from "@zs/contracts";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createEnrichmentSession, createEnrichmentWorker, createFakeEnrichment, createSession, creditWallet, getWallet,
  type EdgeDependencies, type EnrichmentConfigInput, type EnrichmentReport,
} from "../../src/index.js";

const START = Date.parse("2026-10-23T09:00:00.000Z");
let now = START;
let serial = 0;
const clock = { now: () => new Date(now) };
const baseCfg: EnrichmentConfigInput = { provider: "fake", archiveConfirmedOff: true };
const HIT = {
  status: "hit", callId: "call-1", provider: "fake-co", costMicro: 40_000,
  fields: { name: "Acme Inc", industry: "Software", employees: "120", location: "Austin, Texas, United States" },
} as const;

let db: TestDatabase;
let fx: TwoTenantFixture;
let tA: string;
let tB: string;
let oA: string;
let sA: string;
let oB: string;

const deps = (): EdgeDependencies => ({ db: db.db, clock, generateId: randomUUID });
const enr = (tenant = tA, actor = oA, cfg?: EnrichmentConfigInput) =>
  createEnrichmentSession(deps(), { tenantId: tenant, actorId: actor }, cfg);
const sess = (tenant = tA, actor = oA, cfg: EnrichmentConfigInput = baseCfg) => enr(tenant, actor, cfg);
const rows = <T extends Record<string, any> = Record<string, any>>(sql: string, params: unknown[] = []) =>
  fx.service(async (tx) => (await tx.query<T>(sql, params)).rows);
const wallet = (tenant = tA) => fx.service((tx) => getWallet(tx, tenant));
const fund = (tenant = tA, cents = 1000) => fx.service((tx) => creditWallet(tx, {
  tenantId: tenant, ledgerId: randomUUID(), amount: cents, idempotencyKey: `credit:${randomUUID()}`, now: new Date(now),
}));
const suppress = (email: string, tenant = tA) => rows(
  "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'unsubscribe','test',$3)",
  [tenant, email, new Date(now)]);
const approve = (approvalId: string) =>
  createSession(deps(), { tenantId: tA, actorId: oA }).approveApproval(approvalId, {}, randomUUID());
async function addMember(tenant: string, role: MemberRole) {
  const uid = randomUUID();
  await rows("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    [tenant, randomUUID(), `${role}-${uid.slice(0, 8)}@example.com`, uid, role, new Date(START)]);
  return uid;
}
async function contact(tenant = tA, inp: { email?: string | null; phone?: string | null } = {}) {
  const id = randomUUID();
  const u = String(++serial).padStart(4, "0");
  const email = inp.email === undefined ? `sam${u}@acme.example` : inp.email;
  const phone = inp.phone === undefined ? `+1415555${u}` : inp.phone;
  await rows("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
    "VALUES ($1,$2,'Sam Buyer',$3,$4,$5,$5)", [tenant, id, email, phone, new Date(START)]);
  return id;
}
function harness(opts: Parameters<typeof createFakeEnrichment>[0] = {}, cfg: EnrichmentConfigInput = baseCfg) {
  const reports: EnrichmentReport[] = [];
  const fake = createFakeEnrichment<{ reserved: number; status: string }>({
    ...opts,
    async onCall(call) {
      const w = await wallet(call.tenantId);
      const q = "SELECT status FROM enrichment_requests WHERE tenant_id=$1 AND id=$2";
      const status = (await rows<{ status: string }>(q, [call.tenantId, call.idempotencyKey.replace("enrichment:", "")]))[0]!.status;
      return { reserved: w.reserved, status };
    },
  });
  const worker = createEnrichmentWorker({
    service: fx.service, port: fake, clock, generateId: randomUUID, report: (e) => reports.push(e),
    config: { workerId: `w-${randomUUID().slice(0, 8)}`, enrichment: cfg },
  });
  return { fake, worker, reports };
}
const req = (cid: string, tenant = tA, actor = oA, cfg: EnrichmentConfigInput = baseCfg, key = randomUUID()) =>
  enr(tenant, actor, cfg).requestEnrichment({ op: "company.enrich", contactId: cid }, key);

beforeAll(async () => { db = await createTestDatabase(); fx = await createTwoTenantFixture(db); });
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  now += 3 * 24 * 60 * 60 * 1000;
  await rows("DELETE FROM enrichment_results");
  await rows("DELETE FROM enrichment_requests");
  [tA, tB] = [randomUUID(), randomUUID()];
  await rows("INSERT INTO tenants (tenant_id,name) VALUES ($1,'Tenant A'),($2,'Tenant B')", [tA, tB]);
  [oA, sA, oB] = [await addMember(tA, "owner"), await addMember(tA, "staff"), await addMember(tB, "owner")];
});

describe("happy path and permissions (E-4, E-8, E-10, E-11, E-13, E-14)", () => {
  it("holds, calls once with cap/tag, captures once, proposes, approves two, isolates tenant B", async () => {
    await fund();
    const cid = await contact();
    const { fake, worker } = harness({ script: [HIT] });
    const key = randomUUID();
    const made = await req(cid, tA, oA, baseCfg, key);
    expect(made.result).toMatchObject({ contactId: cid, status: "pending", domain: "acme.example", priceCents: 5 });
    expect((await req(cid, tA, oA, baseCfg, key)).result.id).toBe(made.result.id);
    expect(fake.calls).toHaveLength(0);

    await worker.runOnce();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      idempotencyKey: `enrichment:${made.result.id}`, capHeader: "0.05", tag: tA,
      input: { domain: "acme.example" }, tool: "treg.companies.enrich", seen: { reserved: 5, status: "leased" },
    });
    expect(Object.keys(fake.calls[0]!.input)).toEqual(["domain"]);
    expect(await wallet()).toMatchObject({ balance: 995, reserved: 0 });
    expect(await rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tA])).toHaveLength(1);
    expect(await sess().getRequest(made.result.id)).toMatchObject({ status: "succeeded", reason: null });
    const stored = await rows(
      "SELECT field,provider,treg_call_id,approval_id FROM enrichment_results WHERE tenant_id=$1 ORDER BY field", [tA]);
    expect(stored.map((r) => r.field)).toEqual(["employees", "industry", "location", "name"]);
    expect(stored.every((r) => r.provider === "fake-co" && r.treg_call_id === "call-1" && r.approval_id)).toBe(true);

    const detail = await sess(tA, sA).getContactEnrichment(cid);
    expect([detail.profile, detail.results.length]).toEqual([null, 4]);
    const cname = (await rows("SELECT display_name FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tA, cid]))[0]!.display_name;
    expect(cname).toBe("Sam Buyer");
    const pending = await rows("SELECT action_type,status,summary FROM approvals WHERE tenant_id=$1", [tA]);
    expect(pending).toHaveLength(4);
    expect(pending.every((r) => r.action_type === "contact.profile.apply" && r.status === "pending")).toBe(true);
    expect(JSON.stringify(pending.map((r) => r.summary))).not.toMatch(/Acme|Software|Austin/);

    for (const r of detail.results.filter((x) => x.field === "name" || x.field === "industry")) await approve(r.approvalId!);
    expect((await sess().getContactEnrichment(cid)).profile)
      .toMatchObject({ companyName: "Acme Inc", companyIndustry: "Software", companyEmployees: null, companyLocation: null });
    expect(await rows("SELECT source,source_ref FROM source_records WHERE tenant_id=$1 AND subject_id=$2", [tA, cid]))
      .toEqual([{ source: "enrichment.treg", source_ref: "call-1" }]);

    await expect(sess(tB, oB).getRequest(made.result.id)).rejects.toMatchObject({ code: "NotFound" });
    await expect(sess(tB, oB).getContactEnrichment(cid)).rejects.toMatchObject({ code: "NotFound" });
    expect(await rows("SELECT 1 FROM approvals WHERE tenant_id=$1", [tB])).toHaveLength(0);
    await expect(req(cid, tA, sA)).rejects.toMatchObject({ code: "TenantDenied" });
    await expect(sess(tA, randomUUID()).getContactEnrichment(cid)).rejects.toMatchObject({ code: "TenantDenied" });
  });
});

describe("refusals without provider calls (E-5..E-9)", () => {
  async function expectRefused(cid: string, cfg: EnrichmentConfigInput, reason: string) {
    const { fake, worker } = harness({}, cfg);
    await expect(req(cid, tA, oA, cfg)).rejects.toMatchObject({ code: "Conflict", details: { reason } });
    await worker.runOnce();
    expect(fake.calls).toHaveLength(0);
    expect(await rows("SELECT 1 FROM enrichment_requests WHERE tenant_id=$1", [tA])).toHaveLength(0);
  }

  it.each<[string, { email?: string | null; phone?: string | null }, string]>([
    ["+44 phone", { phone: "+447700900123" }, "enrichment_region_blocked"],
    [".de domain", { email: "ann@firma.de" }, "enrichment_region_blocked"],
    ["unknown region", { phone: null }, "enrichment_region_unknown"],
    ["consumer mailbox", { email: "ann@gmail.com" }, "enrichment_no_company_domain"],
  ])("refuses %s", async (_label, inp, reason) => {
    await fund();
    await expectRefused(await contact(tA, inp), baseCfg, reason);
  });

  it("refuses do_not_enrich, suppressed, staff unblock, and passes after owner attestation", async () => {
    await fund();
    const blocked = await contact();
    await sess(tA, sA).block(blocked, { reason: "asked us not to" }, randomUUID());
    await expectRefused(blocked, baseCfg, "enrichment_blocked");
    await expect(sess(tA, sA).unblock(blocked, randomUUID())).rejects.toMatchObject({ code: "TenantDenied" });
    const sup = await contact(tA, { email: "ann@suppressed.example" });
    await suppress("ann@suppressed.example");
    await expectRefused(sup, baseCfg, "enrichment_blocked");

    const att = await contact(tA, { phone: null });
    await sess().attestRegion(att, randomUUID());
    const { fake, worker } = harness();
    await req(att);
    await worker.runOnce();
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses bad config, low funds, daily caps, owner token, and global daily cap", async () => {
    await fund();
    await fund(tB, 4);
    const cid = await contact();
    const badCfgs: EnrichmentConfigInput[] = [
      { provider: "fake", archiveConfirmedOff: false },
      { provider: "fake", archiveConfirmedOff: true, disabled: true },
      { archiveConfirmedOff: true },
    ];
    for (const cfg of badCfgs) await expectRefused(cid, cfg, "enrichment_unavailable");
    const noCfg = enr(tA, oA, undefined).requestEnrichment({ op: "company.enrich", contactId: cid }, randomUUID());
    await expect(noCfg).rejects.toMatchObject({ code: "Conflict" });
    await expect(req(await contact(tB), tB, oB))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "insufficient_funds" } });

    const capped = { ...baseCfg, tenantDailyCap: 1 };
    const h1 = harness({}, capped);
    await req(await contact(), tA, oA, capped);
    await expect(req(await contact(), tA, oA, capped))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "enrichment_daily_cap" } });
    await h1.worker.runOnce();
    expect(h1.fake.calls).toHaveLength(1);

    const own = harness({ role: "owner" });
    const oMade = await req(await contact());
    await own.worker.runOnce();
    expect([own.fake.calls.length, own.reports.map((r) => r.code).includes("treg_token_is_owner")]).toEqual([0, true]);
    expect(await sess().getRequest(oMade.result.id)).toMatchObject({ status: "blocked", reason: "enrichment_unavailable" });
    expect(await wallet()).toMatchObject({ balance: 1000, reserved: 0 });
  });

  it("enforces global daily cap across tenants", async () => {
    await fund();
    await fund(tB, 1000);
    const capped = { ...baseCfg, globalDailyCap: 1 };
    const { fake, worker } = harness({}, capped);
    const a = await req(await contact(), tA, oA, capped);
    const b = await req(await contact(tB), tB, oB, capped);
    await worker.runOnce();
    expect(fake.calls).toHaveLength(1);
    const statuses = [(await sess().getRequest(a.result.id)).status, (await sess(tB, oB).getRequest(b.result.id)).status].sort();
    expect(statuses).toEqual(["daily_cap", "no_match"]);
    expect([(await wallet()).reserved, (await wallet(tB)).reserved]).toEqual([0, 0]);
  });
});

describe("outcomes and review fixes (E-6, E-7, E-10..E-17)", () => {
  it("handles miss and timeout replay capturing once", async () => {
    await fund();
    const m = harness({ script: [{ status: "miss", callId: "call-m", provider: null, costMicro: 0 }] });
    const mMade = await req(await contact());
    await m.worker.runOnce();
    expect(await sess().getRequest(mMade.result.id)).toMatchObject({ status: "no_match" });
    expect([await wallet(), await rows("SELECT 1 FROM enrichment_results WHERE tenant_id=$1", [tA])])
      .toEqual([expect.objectContaining({ balance: 1000, reserved: 0 }), []]);

    const resBefore = (await rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1", [tA])).length;
    const t = harness({ script: [{ status: "uncertain", code: "provider_timeout" }, HIT] });
    const tMade = await req(await contact());
    await t.worker.runOnce();
    expect([await sess().getRequest(tMade.result.id), await wallet()])
      .toEqual([expect.objectContaining({ status: "uncertain" }), expect.objectContaining({ balance: 1000, reserved: 5 })]);
    now += 10 * 60_000;
    await t.worker.runOnce();
    expect(t.fake.calls.map((c) => c.idempotencyKey)).toEqual([`enrichment:${tMade.result.id}`, `enrichment:${tMade.result.id}`]);
    expect(await wallet()).toMatchObject({ balance: 995, reserved: 0 });
    expect(await rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tA])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1", [tA])).toHaveLength(resBefore + 1);
  });

  it("handles FR discard, low balance report, key_expired, purge, .de move, suppression and masking", async () => {
    await fund();
    const frCid = await contact();
    const fr = harness({ script: [{ ...HIT, fields: { name: "Acme SA", location: "Paris, France" } }] });
    const frMade = await req(frCid);
    await fr.worker.runOnce();
    expect(await sess().getRequest(frMade.result.id)).toMatchObject({ status: "region_blocked_after_call" });
    expect((await sess().getContactEnrichment(frCid)).profile).toMatchObject({ country: "FR", companyName: null });
    await expect(req(frCid)).rejects.toMatchObject({ details: { reason: "enrichment_region_blocked" } });

    const low = harness({ script: [HIT], balanceMicro: 4_990_000 });
    await req(await contact());
    await low.worker.runOnce();
    expect(low.reports).toContainEqual({ code: "treg_balance_low", balanceMicro: 4_990_000 });
    expect(low.reports.filter((r) => r.code === "treg_balance_low").every((r) => r.tenantId === undefined)).toBe(true);
    const ok = harness({ script: [HIT], balanceMicro: 5_000_000 });
    await req(await contact());
    await ok.worker.runOnce();
    expect(ok.reports.map((r) => r.code)).not.toContain("treg_balance_low");

    const lost = harness({ script: [{ status: "key_expired", callId: null }], lookups: [{ status: "charged", callId: "call-lost" }] });
    const lMade = await req(await contact());
    await lost.worker.runOnce();
    expect([lost.fake.lookupCalls.length, (await sess().getRequest(lMade.result.id)).status, (await wallet()).reserved])
      .toEqual([1, "answer_lost", 0]);

    const pCid = await contact();
    const p = harness({ script: [HIT] });
    await req(pCid);
    await p.worker.runOnce();
    const pendingBefore = (await rows("SELECT 1 FROM enrichment_results WHERE tenant_id=$1", [tA])).length;
    await approve((await sess().getContactEnrichment(pCid)).results.find((r) => r.field === "name")!.approvalId!);
    now += 31 * 24 * 60 * 60 * 1000;
    expect(await p.worker.purgeExpired()).toBe(pendingBefore);
    const after = await sess().getContactEnrichment(pCid);
    expect([after.results.length, after.profile]).toEqual([0, expect.objectContaining({ companyName: "Acme Inc" })]);

    const c1 = await contact();
    const r1 = await req(c1);
    const qProf = "INSERT INTO crm_contact_profile (tenant_id,contact_id,company_domain,updated_at) VALUES ($1,$2,'firma.de',$3)";
    await rows(qProf, [tA, c1, new Date(now)]);
    await p.worker.runOnce();
    expect([p.fake.calls.length, await sess().getRequest(r1.result.id)])
      .toEqual([1, expect.objectContaining({ status: "blocked", reason: "enrichment_region_blocked" })]);

    const c2 = await contact(tA, { email: "ann@later-suppressed.example" });
    await req(c2);
    await p.worker.runOnce();
    const apId = (await sess().getContactEnrichment(c2)).results.find((r) => r.field === "name")!.approvalId!;
    await suppress("ann@later-suppressed.example");
    await approve(apId).catch(() => undefined);
    expect((await sess().getContactEnrichment(c2)).profile?.companyName ?? null).toBeNull();

    const r3 = await req(await contact());
    const qDead = "UPDATE enrichment_requests SET status='dead',final_reason='outcome_unknown' WHERE tenant_id=$1 AND id=$2";
    await rows(qDead, [tA, r3.result.id]);
    expect(await sess().getRequest(r3.result.id)).toMatchObject({ status: "dead", reason: "enrichment_unavailable" });
  });
});
