// hub-access.md H-1, H-3, H-8, H-11..H-14: read-scope expiry, lock/checks, usage ledger & RLS.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTOMATION_SCOPES, READ_SCOPES } from "@zs/contracts";
import { createTokenReads, recordTokenUsage, USAGE_RETENTION_DAYS, type AutomationPrincipal } from "../../src/index.js";
import { DAY, errCode, HOUR, START, useAutomationSuite, waitFor, watchedDb } from "./helpers.js";
import { gate } from "../delivery/fakes.js";

const s = useAutomationSuite();
const seedSite = async (tid: string) => {
  const id = randomUUID();
  await s.pool("INSERT INTO sites (tenant_id,id,name,created_at,updated_at) VALUES ($1,$2,'Site',now(),now())", [tid, id]);
  return id;
};
const usage = (p: AutomationPrincipal, c = { requests: 1, reads: 1, proposals: 0, refusals: 0 }) => recordTokenUsage(s.h.deps(), p, c);
const seedUsage = (tid: string, tokenId: string, hour: Date, reqs = 1) =>
  s.exec("INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests) VALUES ($1,$2,$3,$4)", [tid, tokenId, hour, reqs]);

describe("read token expiry, scopes and sites:publish (H-1, H-12..H-14)", () => {
  it("sets default/explicit expiry, validates bounds, all 11 scopes, sites:publish and rev-4 replay", async () => {
    const admin = s.adminA();
    expect([(await s.mint(["contacts:read"])).token.expiresAt, (await s.mint(["contacts:propose"])).token.expiresAt,
      (await s.mint(["contacts:propose", "deals:read"], s.a, { expiresInDays: 365 })).token.expiresAt,
      (await admin.createToken({ name: "Old", scopes: ["bookings:propose"], expiresInDays: null }, randomUUID())).token.expiresAt])
      .toEqual([new Date(START + 90 * DAY).toISOString(), null, new Date(START + 365 * DAY).toISOString(), null]);
    for (const expiresInDays of [null, 0, 366, 1.5])
      expect(await admin.createToken({ name: "No", scopes: ["inbox:read"], expiresInDays }, randomUUID()).catch(errCode))
        .toBe("ValidationFailed");

    const [own, foreign] = [await seedSite(s.a.tenantId), await seedSite(s.b.tenantId)];
    const all = await s.mint([...AUTOMATION_SCOPES], s.a, { siteIds: [own] });
    expect([[...all.principal.scopes].sort(), all.token.siteIds]).toEqual([[...AUTOMATION_SCOPES].sort(), [own]]);
    for (const req of [
      { scopes: ["sites:publish"] }, { scopes: ["sites:publish"], siteIds: [] }, { scopes: ["sites:publish"], siteIds: [own, own] },
      { scopes: ["sites:publish"], siteIds: Array.from({ length: 11 }, randomUUID) }, { scopes: ["contacts:read"], siteIds: [own] },
      { scopes: ["sites:publish"], siteIds: [own], expiresInDays: null },
    ]) expect(await admin.createToken({ name: "No", ...req } as never, randomUUID()).catch(errCode)).toBe("ValidationFailed");
    const count = () => s.count("SELECT 1 FROM automation_tokens WHERE tenant_id=$1", [s.a.tenantId]);
    const before = await count();
    for (const siteId of [foreign, randomUUID()])
      expect(await admin.createToken({ name: "No", scopes: ["sites:publish"], siteIds: [siteId] }, randomUUID()).catch(errCode))
        .toBe("ValidationFailed");
    const { token, principal } = await s.mint(["sites:publish"], s.a, { siteIds: [own] });
    expect([await count(), token, token.expiresAt !== null, await s.inb().whoAmI(principal),
      await s.inb().whoAmI((await s.mint(["contacts:propose"])).principal)]).toEqual([
      before + 1, expect.objectContaining({ scopes: ["sites:publish"], siteIds: [own] }), true,
      expect.objectContaining({ tenantId: s.a.tenantId, siteIds: [own], scopes: ["sites:publish"] }),
      expect.objectContaining({ tenantId: s.a.tenantId, siteIds: [] }),
    ]);

    const [body, cKey, rKey] = [{ name: "Before rev 4", scopes: ["contacts:propose"] }, randomUUID(), randomUUID()];
    const made = await admin.createToken(body, cKey);
    const stored = await s.rows("SELECT payload FROM actions WHERE tenant_id=$1 AND payload->>'tokenId'=$2", [s.a.tenantId, made.token.id]);
    expect(stored[0]!.payload).not.toHaveProperty("siteIds");
    const strip = () => s.exec("UPDATE actions SET result = result - 'siteIds' WHERE tenant_id=$1 AND payload->>'tokenId'=$2",
      [s.a.tenantId, made.token.id]);
    await strip();
    const replay = await admin.createToken(body, cKey);
    await admin.revokeToken(made.token.id, {}, rKey); await strip();
    expect([replay.token.id, replay.token.siteIds, (await admin.revokeToken(made.token.id, {}, rKey)).siteIds])
      .toEqual([made.token.id, [], []]);
  });

  it.each(["NULL", "created_at + interval '9000 hours'", "created_at + interval '1 hour'"])(
    "DB check refuses read token expires_at=%s", async (expr) => {
      const { token } = await s.mint(["results:read"]);
      await expect(s.pool(`UPDATE automation_tokens SET expires_at = ${expr} WHERE tenant_id=$1 AND id=$2`,
        [s.a.tenantId, token.id])).rejects.toMatchObject({ code: "23514" });
    });
});

describe("the read adapter (H-3)", () => {
  it("checks scopes pre-read, checks clock post-lock, isolates tenants and rejects forged principals", async () => {
    const seen: string[] = [];
    const reads = createTokenReads({ ...s.h.deps(), db: watchedDb(s.h.deps().db, (sql) => { seen.push(sql); }) });
    const { token, principal } = await s.mint(["contacts:read"]);
    await reads.listContacts(principal, {});
    for (const fn of [() => reads.listDeals(principal, {}), () => reads.getBusiness(principal), () => reads.listThreads(principal, {})])
      expect(await fn().catch(errCode)).toBe("TenantDenied");
    seen.length = 0;
    expect([await reads.homeResults(principal, {}).catch(errCode),
      seen.filter((q) => /crm_|bookings|intake_items|business_profiles/.test(q) && !/automation_tokens/.test(q))])
      .toEqual(["TenantDenied", []]);
    await s.adminA().revokeToken(token.id, {}, randomUUID());
    expect(await reads.listContacts(principal, {}).catch(errCode)).toBe("Unauthenticated");

    const exp = await s.mint(["contacts:read"], s.a, { expiresInDays: 1 });
    await reads.listContacts(exp.principal, {}); s.adv(DAY + HOUR);
    try { expect(await reads.listContacts(exp.principal, {}).catch(errCode)).toBe("Unauthenticated"); } finally { s.set(START); }

    const mine = (await s.sessA().upsertContact(
      { displayName: "Rowan", email: `r-${randomUUID().slice(0, 6)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const theirs = (await s.sessB().upsertContact(
      { displayName: "Bea", email: `b-${randomUUID().slice(0, 6)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const [a, b] = [(await s.mint([...READ_SCOPES], s.a)).principal, (await s.mint([...READ_SCOPES], s.b)).principal];
    const ids = (await reads.listContacts(a, {})).items.map((i) => i.id);
    expect([ids.includes(mine), ids.includes(theirs), await reads.getContact(a, theirs).catch(errCode),
      (await reads.getContact(b, theirs)).id,
      await reads.getContact(b, mine).catch(errCode), (await reads.listContacts(a, { ids: theirs })).items,
      await reads.getThread(a, `c_${theirs}`).catch(errCode), (await reads.listPipelines(a)).items.map((p) => p.id),
      (await reads.listResources(a)).items.map((r) => r.id), (await reads.listPipelines(b)).items.map((p) => p.id),
      await reads.listDeals(a, { contactId: theirs }),
      await reads.listContacts({ ...a, tenantId: s.b.tenantId }, {}).catch(errCode)]).toEqual([
      true, false, "NotFound", theirs, "NotFound", [], "NotFound", [s.a.pipelineId], [s.a.resourceId], [s.b.pipelineId],
      expect.objectContaining({ items: [] }), "Unauthenticated",
    ]);
    await reads.listBookings(a, {}); await reads.listThreads(a, {}); await reads.homeResults(a, { zone: "UTC" });
  });

  it("makes revoke wait for an in-flight read holding the lock, then refuses the next read", async () => {
    const [{ token, principal }, g] = [await s.mint(["contacts:read"]), gate()];
    const slow = createTokenReads({
      ...s.h.deps(), db: watchedDb(s.h.deps().db, async (sql) => { if (/FROM crm_contacts/i.test(sql)) { g.reached(); await g.wait; } }),
    });
    const inFlight = slow.listContacts(principal, {}); await g.arrived;
    let revoked = false;
    const revoking = s.adminA().revokeToken(token.id, {}, randomUUID()).then(() => { revoked = true; });
    await waitFor(async () => Number((await s.pool<{ n: string }>(
      "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' "
      + "AND query ILIKE '%automation_tokens%' AND query ILIKE '%FOR UPDATE%'"))[0]!.n) > 0, "revoke waiting on token lock");
    expect(revoked).toBe(false); g.release();
    expect((await inFlight).items).toBeInstanceOf(Array); await revoking;
    expect(await createTokenReads(s.h.deps()).listContacts(principal, {}).catch(errCode)).toBe("Unauthenticated");
  });
});

describe("usage record (H-8, H-11)", () => {
  it("aggregates hourly usage, enforces 168h window, owner-only reads, RLS, monotonicity and FK", async () => {
    const { token, principal } = await s.mint(["contacts:read"]);
    await usage(principal);
    await Promise.all([
      usage(principal, { requests: 1, reads: 0, proposals: 1, refusals: 0 }),
      usage(principal, { requests: 1, reads: 0, proposals: 0, refusals: 1 }),
    ]);
    expect([await s.adminB().tokenUsage(token.id).catch(errCode),
      await s.adminA(s.a.staffId).tokenUsage(token.id).catch(errCode)]).toEqual(["NotFound", "TenantDenied"]);
    await seedUsage(principal.tenantId, token.id, new Date(START + HOUR), 7);
    try {
      expect((await s.adminA().tokenUsage(token.id)).totals).toEqual({ requests: 3, reads: 1, proposals: 1, refusals: 1 });
      s.set(START + 167 * HOUR);
      expect((await s.adminA().tokenUsage(token.id)).hours.map((r) => r.hour)).toContain(new Date(START).toISOString());
      s.set(START + 168 * HOUR);
      const edge = await s.adminA().tokenUsage(token.id);
      expect([edge.hours.map((r) => r.hour).includes(new Date(START).toISOString()),
        edge.hours.map((r) => r.hour).includes(new Date(START + HOUR).toISOString()), edge.totals.requests]).toEqual([false, true, 7]);
      s.adv(8 * DAY);
      expect((await s.adminA().tokenUsage(token.id)).hours).toEqual([]);
    } finally { s.set(START); }

    const db = s.h.deps().db;
    const read = (tid: string) =>
      db.tenant(tid, async (tx) => (await tx.query("SELECT * FROM automation_token_usage WHERE token_id=$1", [token.id])).rows);
    expect([(await read(s.a.tenantId)).length, await read(s.b.tenantId),
      await db.tenant(s.b.tenantId, async (tx) =>
        (await tx.query("UPDATE automation_token_usage SET requests=requests+1 WHERE token_id=$1", [token.id])).rowCount)])
      .toEqual([2, [], 0]);
    for (const [tid, sql, p] of [
      [s.b.tenantId, "DELETE FROM automation_token_usage WHERE token_id=$1", [token.id]],
      [s.b.tenantId, "INSERT INTO automation_token_usage (tenant_id, token_id, hour) VALUES ($1,$2,$3)",
        [s.a.tenantId, token.id, new Date(START + 5 * HOUR)]],
      [s.a.tenantId, "UPDATE automation_token_usage SET hour=hour+interval '1 hour' WHERE token_id=$1", [token.id]],
    ] as const) await expect(db.tenant(tid, (tx) => tx.query(sql, [...p]))).rejects.toMatchObject({ code: "42501" });
    for (const col of ["requests", "reads", "proposals", "refusals"])
      await expect(db.tenant(s.a.tenantId, (tx) =>
        tx.query(`UPDATE automation_token_usage SET ${col}=${col}-1 WHERE token_id=$1`, [token.id])))
        .rejects.toMatchObject({ code: "23514" });
    await db.tenant(s.a.tenantId, (tx) =>
      tx.query("UPDATE automation_token_usage SET requests=requests+4 WHERE token_id=$1 AND hour=$2", [token.id, new Date(START)]));
    expect(await s.rows("SELECT requests, reads, proposals, refusals FROM automation_token_usage WHERE token_id=$1 AND hour=$2",
      [token.id, new Date(START)])).toEqual([{ requests: 7, reads: 1, proposals: 1, refusals: 1 }]);
    await expect(db.tenant(s.b.tenantId, (tx) =>
      tx.query("INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests) VALUES ($1,$2,$3,1)",
        [s.b.tenantId, token.id, new Date(Math.floor(START / HOUR) * HOUR)]))).rejects.toMatchObject({ code: "23503" });
    expect(await s.rows("SELECT 1 FROM automation_token_usage WHERE tenant_id=$1", [s.b.tenantId])).toEqual([]);
  });

  it("prunes rows older than 30 days in worker passes and bounded batches", async () => {
    const { token, principal } = await s.mint(["contacts:read"]);
    const [old, recent] = [new Date(START - (USAGE_RETENTION_DAYS + 2) * DAY), new Date(START - (USAGE_RETENTION_DAYS - 2) * DAY)];
    for (const hr of [old, new Date(old.getTime() + HOUR), recent]) await seedUsage(principal.tenantId, token.id, hr);
    await usage(principal, { requests: 1, reads: 0, proposals: 0, refusals: 0 });
    expect((await s.w().runOnce()).usagePruned).toBeGreaterThanOrEqual(2);
    expect((await s.rows<{ hour: Date }>("SELECT hour FROM automation_token_usage WHERE token_id=$1 ORDER BY hour", [token.id]))
      .map((r) => r.hour.toISOString())).toEqual([recent.toISOString(), new Date(Math.floor(START / HOUR) * HOUR).toISOString()]);

    const bulk = (await s.mint(["contacts:read"])).token;
    await s.exec(`INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests)
      SELECT $1, $2, $3::timestamptz - n * interval '1 hour', 1 FROM generate_series(0, 2499) n`, [principal.tenantId, bulk.id, old]);
    await seedUsage(principal.tenantId, bulk.id, recent);
    const left = async () =>
      (await s.rows<{ n: string }>("SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1", [bulk.id]))[0]!.n;
    const w = s.w();
    expect([await w.pruneUsage(100), await left(), await w.pruneUsage(1000), await left(), await w.pruneUsage(), await left()])
      .toEqual([500, "2001", 2000, "1", 0, "1"]);
  });
});
