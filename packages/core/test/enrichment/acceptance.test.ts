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
let now = START, serial = 0;
const clock = { now: () => new Date(now) };
const baseCfg: EnrichmentConfigInput = { provider: "fake", archiveConfirmedOff: true };
const HIT = {
  status: "hit", callId: "call-1", provider: "fake-co", costMicro: 40_000,
  fields: { name: "Acme Inc", industry: "Software", employees: "120", location: "Austin, Texas, United States" },
} as const;

let db: TestDatabase, fx: TwoTenantFixture, tA: string, tB: string, oA: string, sA: string, oB: string;
const deps = (): EdgeDependencies => ({ db: db.db, clock, generateId: randomUUID });
const enr = (t = tA, a = oA, cfg?: EnrichmentConfigInput) => createEnrichmentSession(deps(), { tenantId: t, actorId: a }, cfg);
const sess = (t = tA, a = oA, cfg: EnrichmentConfigInput = baseCfg) => enr(t, a, cfg);
const rows = <T extends Record<string, any> = Record<string, any>>(sql: string, p: unknown[] = []) =>
  fx.service(async (tx) => (await tx.query<T>(sql, p)).rows);
const wallet = (t = tA) => fx.service((tx) => getWallet(tx, t));
const fund = (t = tA, amount = 1000) => fx.service((tx) => creditWallet(tx, {
  tenantId: t, ledgerId: randomUUID(), amount, idempotencyKey: `credit:${randomUUID()}`, now: new Date(now),
}));
const suppress = (email: string, t = tA) => rows(
  "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'unsubscribe','test',$3)",
  [t, email, new Date(now)]);
const approve = (id: string) => createSession(deps(), { tenantId: tA, actorId: oA }).approveApproval(id, {}, randomUUID());
const addMember = async (t: string, role: MemberRole) => {
  const uid = randomUUID();
  await rows("INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    [t, randomUUID(), `${role}-${uid.slice(0, 8)}@example.com`, uid, role, new Date(START)]);
  return uid;
};
const contact = async (t = tA, inp: { email?: string | null; phone?: string | null } = {}) => {
  const id = randomUUID(), u = String(++serial).padStart(4, "0");
  await rows("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at) " +
    "VALUES ($1,$2,'Sam Buyer',$3,$4,$5,$5)",
    [t, id, inp.email === undefined ? `sam${u}@acme.example` : inp.email,
      inp.phone === undefined ? `+1415555${u}` : inp.phone, new Date(START)]);
  return id;
};
const harness = (opts: Parameters<typeof createFakeEnrichment>[0] = {}, cfg: EnrichmentConfigInput = baseCfg) => {
  const reports: EnrichmentReport[] = [];
  const fake = createFakeEnrichment<{ reserved: number; status: string }>({
    ...opts,
    async onCall(call) {
      const [{ reserved }, [row]] = await Promise.all([
        wallet(call.tenantId),
        rows<{ status: string }>("SELECT status FROM enrichment_requests WHERE tenant_id=$1 AND id=$2",
          [call.tenantId, call.idempotencyKey.replace("enrichment:", "")]),
      ]);
      return { reserved, status: row!.status };
    },
  });
  const worker = createEnrichmentWorker({
    service: fx.service, port: fake, clock, generateId: randomUUID, report: (e) => reports.push(e),
    config: { workerId: `w-${randomUUID().slice(0, 8)}`, enrichment: cfg },
  });
  return { fake, worker, reports };
};
const req = (cid: string, t = tA, a = oA, cfg: EnrichmentConfigInput = baseCfg, key = randomUUID()) =>
  enr(t, a, cfg).requestEnrichment({ op: "company.enrich", contactId: cid }, key);
const exec = async (opts: Parameters<typeof createFakeEnrichment>[0] = {}, cid?: string, cfg = baseCfg) => {
  const c = cid ?? await contact(), h = harness(opts, cfg), made = await req(c, tA, oA, cfg);
  await h.worker.runOnce();
  return { ...h, cid: c, id: made.result.id };
};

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

describe("happy path, refusals, caps and outcomes (E-4..E-17)", () => {
  it("holds, calls once with cap/tag, captures once, proposes, approves two, isolates tenant B", async () => {
    await fund();
    const cid = await contact(), { fake, worker } = harness({ script: [HIT] }), key = randomUUID();
    const made = await req(cid, tA, oA, baseCfg, key);
    expect(made.result).toMatchObject({ contactId: cid, status: "pending", domain: "acme.example", priceCents: 5 });
    expect([(await req(cid, tA, oA, baseCfg, key)).result.id, fake.calls.length]).toEqual([made.result.id, 0]);

    await worker.runOnce();
    expect([fake.calls.length, Object.keys(fake.calls[0]!.input)]).toEqual([1, ["domain"]]);
    expect(fake.calls[0]).toMatchObject({
      idempotencyKey: `enrichment:${made.result.id}`, capHeader: "0.05", tag: tA,
      input: { domain: "acme.example" }, tool: "treg.companies.enrich", seen: { reserved: 5, status: "leased" },
    });
    const stored = await rows(
      "SELECT field,provider,treg_call_id,approval_id FROM enrichment_results WHERE tenant_id=$1 ORDER BY field", [tA]);
    expect([await wallet(), (await rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tA])).length,
      await sess().getRequest(made.result.id), stored.map((r) => r.field),
      stored.every((r) => r.provider === "fake-co" && r.treg_call_id === "call-1" && r.approval_id)])
      .toEqual([expect.objectContaining({ balance: 995, reserved: 0 }), 1,
        expect.objectContaining({ status: "succeeded", reason: null }), ["employees", "industry", "location", "name"], true]);

    const detail = await sess(tA, sA).getContactEnrichment(cid);
    const cname = (await rows("SELECT display_name FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tA, cid]))[0]!.display_name;
    const pending = await rows("SELECT action_type,status,summary FROM approvals WHERE tenant_id=$1", [tA]);
    expect([detail.profile, detail.results.length, cname, pending.length,
      pending.every((r) => r.action_type === "contact.profile.apply" && r.status === "pending")])
      .toEqual([null, 4, "Sam Buyer", 4, true]);
    expect(JSON.stringify(pending.map((r) => r.summary))).not.toMatch(/Acme|Software|Austin/);

    for (const r of detail.results.filter((x) => x.field === "name" || x.field === "industry")) await approve(r.approvalId!);
    expect((await sess().getContactEnrichment(cid)).profile)
      .toMatchObject({ companyName: "Acme Inc", companyIndustry: "Software", companyEmployees: null, companyLocation: null });
    expect(await rows("SELECT source,source_ref FROM source_records WHERE tenant_id=$1 AND subject_id=$2", [tA, cid]))
      .toEqual([{ source: "enrichment.treg", source_ref: "call-1" }]);

    for (const [fn, code] of [
      [() => sess(tB, oB).getRequest(made.result.id), "NotFound"], [() => sess(tB, oB).getContactEnrichment(cid), "NotFound"],
      [() => req(cid, tA, sA), "TenantDenied"], [() => sess(tA, randomUUID()).getContactEnrichment(cid), "TenantDenied"],
    ] as const) await expect(fn()).rejects.toMatchObject({ code });
    expect(await rows("SELECT 1 FROM approvals WHERE tenant_id=$1", [tB])).toHaveLength(0);
  });

  const expectRefused = async (cid: string, cfg: EnrichmentConfigInput, reason: string) => {
    const { fake, worker } = harness({}, cfg);
    await expect(req(cid, tA, oA, cfg)).rejects.toMatchObject({ code: "Conflict", details: { reason } });
    await worker.runOnce();
    expect([fake.calls.length, (await rows("SELECT 1 FROM enrichment_requests WHERE tenant_id=$1", [tA])).length]).toEqual([0, 0]);
  };

  it("refuses region/domain/block/suppressed/bad-cfg/funds/caps/owner-token; passes after attestation", async () => {
    await fund(); await fund(tB, 4);
    for (const [inp, reason] of [
      [{ phone: "+447700900123" }, "enrichment_region_blocked"], [{ email: "ann@firma.de" }, "enrichment_region_blocked"],
      [{ phone: null }, "enrichment_region_unknown"], [{ email: "ann@gmail.com" }, "enrichment_no_company_domain"],
    ] as const) await expectRefused(await contact(tA, inp), baseCfg, reason);

    const blocked = await contact();
    await sess(tA, sA).block(blocked, { reason: "asked us not to" }, randomUUID());
    await expectRefused(blocked, baseCfg, "enrichment_blocked");
    await expect(sess(tA, sA).unblock(blocked, randomUUID())).rejects.toMatchObject({ code: "TenantDenied" });
    const sup = await contact(tA, { email: "ann@suppressed.example" });
    await suppress("ann@suppressed.example");
    await expectRefused(sup, baseCfg, "enrichment_blocked");

    for (const cfg of [
      { provider: "fake", archiveConfirmedOff: false }, { provider: "fake", archiveConfirmedOff: true, disabled: true },
      { archiveConfirmedOff: true },
    ] as EnrichmentConfigInput[]) await expectRefused(blocked, cfg, "enrichment_unavailable");
    await expect(enr(tA, oA, undefined).requestEnrichment({ op: "company.enrich", contactId: blocked }, randomUUID()))
      .rejects.toMatchObject({ code: "Conflict" });
    await expect(req(await contact(tB), tB, oB)).rejects.toMatchObject({ code: "Conflict", details: { reason: "insufficient_funds" } });

    const capped = { ...baseCfg, tenantDailyCap: 1 }, h1 = harness({}, capped);
    await req(await contact(), tA, oA, capped);
    await expect(req(await contact(), tA, oA, capped))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "enrichment_daily_cap" } });
    await h1.worker.runOnce();
    expect(h1.fake.calls).toHaveLength(1);

    const att = await contact(tA, { phone: null });
    await sess().attestRegion(att, randomUUID());
    expect((await exec({}, att)).fake.calls).toHaveLength(1);

    const own = await exec({ role: "owner" });
    expect([own.fake.calls.length, own.reports.some((r) => r.code === "treg_token_is_owner"),
      await sess().getRequest(own.id), await wallet()]).toEqual([
      0, true, expect.objectContaining({ status: "blocked", reason: "enrichment_unavailable" }),
      expect.objectContaining({ balance: 1000, reserved: 0 })]);
  });

  it("enforces global cap and handles miss/timeout/FR/low-balance/key_expired/purge/.de/suppression/masking", async () => {
    await fund(); await fund(tB, 1000);
    const gCap = { ...baseCfg, globalDailyCap: 1 }, gh = harness({}, gCap);
    const [ga, gb] = [await req(await contact(), tA, oA, gCap), await req(await contact(tB), tB, oB, gCap)];
    await gh.worker.runOnce();
    const gSt = [(await sess().getRequest(ga.result.id)).status, (await sess(tB, oB).getRequest(gb.result.id)).status].sort();
    expect([gh.fake.calls.length, gSt, (await wallet()).reserved, (await wallet(tB)).reserved])
      .toEqual([1, ["daily_cap", "no_match"], 0, 0]);

    const m = await exec({ script: [{ status: "miss", callId: "call-m", provider: null, costMicro: 0 }] });
    expect([await sess().getRequest(m.id), await wallet(), await rows("SELECT 1 FROM enrichment_results WHERE tenant_id=$1", [tA])])
      .toEqual([expect.objectContaining({ status: "no_match" }), expect.objectContaining({ balance: 1000, reserved: 0 }), []]);

    const resBefore = (await rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1", [tA])).length;
    const t = await exec({ script: [{ status: "uncertain", code: "provider_timeout" }, HIT] });
    expect([await sess().getRequest(t.id), await wallet()])
      .toEqual([expect.objectContaining({ status: "uncertain" }), expect.objectContaining({ balance: 1000, reserved: 5 })]);
    now += 10 * 60_000;
    await t.worker.runOnce();
    expect([t.fake.calls.map((c) => c.idempotencyKey), await wallet(),
      (await rows("SELECT 1 FROM wallet_ledger WHERE tenant_id=$1 AND kind='capture'", [tA])).length,
      (await rows("SELECT 1 FROM wallet_reservations WHERE tenant_id=$1", [tA])).length])
      .toEqual([[`enrichment:${t.id}`, `enrichment:${t.id}`], expect.objectContaining({ balance: 995, reserved: 0 }), 1, resBefore + 1]);

    const fr = await exec({ script: [{ ...HIT, fields: { name: "Acme SA", location: "Paris, France" } }] });
    expect([(await sess().getRequest(fr.id)).status, (await sess().getContactEnrichment(fr.cid)).profile])
      .toEqual(["region_blocked_after_call", expect.objectContaining({ country: "FR", companyName: null })]);
    await expect(req(fr.cid)).rejects.toMatchObject({ details: { reason: "enrichment_region_blocked" } });

    const low = await exec({ script: [HIT], balanceMicro: 4_990_000 });
    expect(low.reports).toContainEqual({ code: "treg_balance_low", balanceMicro: 4_990_000 });
    const okBal = await exec({ script: [HIT], balanceMicro: 5_000_000 });
    expect([low.reports.filter((r) => r.code === "treg_balance_low").every((r) => r.tenantId === undefined),
      okBal.reports.map((r) => r.code).includes("treg_balance_low")]).toEqual([true, false]);

    const lost = await exec({ script: [{ status: "key_expired", callId: null }], lookups: [{ status: "charged", callId: "call-lost" }] });
    expect([lost.fake.lookupCalls.length, (await sess().getRequest(lost.id)).status, (await wallet()).reserved])
      .toEqual([1, "answer_lost", 0]);

    const p = await exec({ script: [HIT] });
    const pendingBefore = (await rows("SELECT 1 FROM enrichment_results WHERE tenant_id=$1", [tA])).length;
    await approve((await sess().getContactEnrichment(p.cid)).results.find((r) => r.field === "name")!.approvalId!);
    now += 31 * 24 * 60 * 60 * 1000;
    expect(await p.worker.purgeExpired()).toBe(pendingBefore);
    const after = await sess().getContactEnrichment(p.cid);
    expect([after.results.length, after.profile]).toEqual([0, expect.objectContaining({ companyName: "Acme Inc" })]);

    const c1 = await contact(), r1 = await req(c1);
    await rows("INSERT INTO crm_contact_profile (tenant_id,contact_id,company_domain,updated_at) VALUES ($1,$2,'firma.de',$3)",
      [tA, c1, new Date(now)]);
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
    await rows("UPDATE enrichment_requests SET status='dead',final_reason='outcome_unknown' WHERE tenant_id=$1 AND id=$2",
      [tA, r3.result.id]);
    expect(await sess().getRequest(r3.result.id)).toMatchObject({ status: "dead", reason: "enrichment_unavailable" });
  });
});
