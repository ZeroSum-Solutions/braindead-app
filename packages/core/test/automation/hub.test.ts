// hub-access.md H-1, H-3, H-8, H-11..H-14: read-scope expiry, lock/checks, usage ledger & RLS.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTOMATION_SCOPES, READ_SCOPES } from "@zs/contracts";
import { createTokenReads, recordTokenUsage, USAGE_RETENTION_DAYS, type AutomationPrincipal } from "../../src/index.js";
import { createAutomationHarness, DAY, errCode, HOUR, START, waitFor, watchedDb, type AutomationHarness } from "./helpers.js";
import { gate } from "../delivery/fakes.js";

let h: AutomationHarness;
beforeAll(async () => { h = await createAutomationHarness(); });
afterAll(async () => { await h?.close(); });

const seedSite = async (tid: string) => {
  const id = randomUUID();
  await h.database.pool.query("INSERT INTO sites (tenant_id,id,name,created_at,updated_at) VALUES ($1,$2,'Site',now(),now())", [tid, id]);
  return id;
};
const usage = (p: AutomationPrincipal, c = { requests: 1, reads: 1, proposals: 0, refusals: 0 }) => recordTokenUsage(h.deps(), p, c);
const seedUsage = (tid: string, tokenId: string, hour: Date, reqs = 1) =>
  h.exec("INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests) VALUES ($1,$2,$3,$4)", [tid, tokenId, hour, reqs]);

describe("read token expiry, scopes and sites:publish (H-1, H-12..H-14)", () => {
  it("sets default/explicit expiry, validates bounds, all 11 scopes, sites:publish and rev-4 replay", async () => {
    expect((await h.mint(["contacts:read"])).token.expiresAt).toBe(new Date(START + 90 * DAY).toISOString());
    expect((await h.mint(["contacts:propose"])).token.expiresAt).toBeNull();
    expect((await h.mint(["contacts:propose", "deals:read"], h.a, { expiresInDays: 365 })).token.expiresAt)
      .toBe(new Date(START + 365 * DAY).toISOString());
    const admin = h.admin(h.a);
    for (const expiresInDays of [null, 0, 366, 1.5])
      expect(await admin.createToken({ name: "No", scopes: ["inbox:read"], expiresInDays }, randomUUID()).catch(errCode))
        .toBe("ValidationFailed");
    expect((await admin.createToken({ name: "Old", scopes: ["bookings:propose"], expiresInDays: null }, randomUUID())).token.expiresAt)
      .toBeNull();

    const [own, foreign] = [await seedSite(h.a.tenantId), await seedSite(h.b.tenantId)];
    const all = await h.mint([...AUTOMATION_SCOPES], h.a, { siteIds: [own] });
    expect([[...all.principal.scopes].sort(), all.token.siteIds]).toEqual([[...AUTOMATION_SCOPES].sort(), [own]]);
    for (const req of [
      { scopes: ["sites:publish"] }, { scopes: ["sites:publish"], siteIds: [] }, { scopes: ["sites:publish"], siteIds: [own, own] },
      { scopes: ["sites:publish"], siteIds: Array.from({ length: 11 }, randomUUID) },
      { scopes: ["contacts:read"], siteIds: [own] }, { scopes: ["sites:publish"], siteIds: [own], expiresInDays: null },
    ]) expect(await admin.createToken({ name: "No", ...req } as never, randomUUID()).catch(errCode)).toBe("ValidationFailed");
    const count = async () =>
      (await h.database.pool.query("SELECT count(*)::int AS n FROM automation_tokens WHERE tenant_id=$1", [h.a.tenantId])).rows[0].n;
    const before = await count();
    for (const siteId of [foreign, randomUUID()])
      expect(await admin.createToken({ name: "No", scopes: ["sites:publish"], siteIds: [siteId] }, randomUUID()).catch(errCode))
        .toBe("ValidationFailed");
    expect(await count()).toBe(before);
    const { token, principal } = await h.mint(["sites:publish"], h.a, { siteIds: [own] });
    expect(token).toMatchObject({ scopes: ["sites:publish"], siteIds: [own] });
    expect(token.expiresAt).not.toBeNull();
    expect(await h.inbound().whoAmI(principal)).toMatchObject({ tenantId: h.a.tenantId, siteIds: [own], scopes: ["sites:publish"] });
    expect(await h.inbound().whoAmI((await h.mint(["contacts:propose"])).principal)).toMatchObject({ tenantId: h.a.tenantId, siteIds: [] });

    const [body, cKey, rKey] = [{ name: "Before rev 4", scopes: ["contacts:propose"] }, randomUUID(), randomUUID()];
    const made = await admin.createToken(body, cKey);
    const stored = (await h.database.pool.query(
      "SELECT payload FROM actions WHERE tenant_id=$1 AND payload->>'tokenId'=$2", [h.a.tenantId, made.token.id])).rows;
    expect(stored[0].payload).not.toHaveProperty("siteIds");
    const strip = () => h.database.pool.query(
      "UPDATE actions SET result = result - 'siteIds' WHERE tenant_id=$1 AND payload->>'tokenId'=$2", [h.a.tenantId, made.token.id]);
    await strip();
    const replay = await admin.createToken(body, cKey);
    expect([replay.token.id, replay.token.siteIds]).toEqual([made.token.id, []]);
    await admin.revokeToken(made.token.id, {}, rKey);
    await strip();
    expect((await admin.revokeToken(made.token.id, {}, rKey)).siteIds).toEqual([]);
  });

  it.each(["NULL", "created_at + interval '9000 hours'", "created_at + interval '1 hour'"])(
    "DB check refuses read token expires_at=%s", async (expr) => {
      const { token } = await h.mint(["results:read"]);
      await expect(h.database.pool.query(
        `UPDATE automation_tokens SET expires_at = ${expr} WHERE tenant_id=$1 AND id=$2`, [h.a.tenantId, token.id]))
        .rejects.toMatchObject({ code: "23514" });
    });
});

describe("the read adapter (H-3)", () => {
  it("checks scopes pre-read, checks clock post-lock, isolates tenants and rejects forged principals", async () => {
    const seen: string[] = [];
    const reads = createTokenReads({ ...h.deps(), db: watchedDb(h.deps().db, (sql) => { seen.push(sql); }) });
    const { token, principal } = await h.mint(["contacts:read"]);
    await reads.listContacts(principal, {});
    for (const fn of [() => reads.listDeals(principal, {}), () => reads.getBusiness(principal), () => reads.listThreads(principal, {})])
      expect(await fn().catch(errCode)).toBe("TenantDenied");
    seen.length = 0;
    expect(await reads.homeResults(principal, {}).catch(errCode)).toBe("TenantDenied");
    expect(seen.filter((s) => /crm_|bookings|intake_items|business_profiles/.test(s) && !/automation_tokens/.test(s))).toEqual([]);
    await h.admin(h.a).revokeToken(token.id, {}, randomUUID());
    expect(await reads.listContacts(principal, {}).catch(errCode)).toBe("Unauthenticated");

    const exp = await h.mint(["contacts:read"], h.a, { expiresInDays: 1 });
    await reads.listContacts(exp.principal, {});
    h.clock.advance(DAY + HOUR);
    try { expect(await reads.listContacts(exp.principal, {}).catch(errCode)).toBe("Unauthenticated"); } finally { h.clock.set(START); }

    const mine = (await h.session(h.a).upsertContact(
      { displayName: "Rowan", email: `r-${randomUUID().slice(0, 6)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const theirs = (await h.session(h.b).upsertContact(
      { displayName: "Bea", email: `b-${randomUUID().slice(0, 6)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const [a, b] = [(await h.mint([...READ_SCOPES], h.a)).principal, (await h.mint([...READ_SCOPES], h.b)).principal];
    const ids = (await reads.listContacts(a, {})).items.map((i) => i.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    expect([await reads.getContact(a, theirs).catch(errCode), (await reads.getContact(b, theirs)).id,
      await reads.getContact(b, mine).catch(errCode), (await reads.listContacts(a, { ids: theirs })).items,
      await reads.getThread(a, `c_${theirs}`).catch(errCode)]).toEqual(["NotFound", theirs, "NotFound", [], "NotFound"]);
    expect([(await reads.listPipelines(a)).items.map((p) => p.id), (await reads.listResources(a)).items.map((r) => r.id),
      (await reads.listPipelines(b)).items.map((p) => p.id)]).toEqual([[h.a.pipelineId], [h.a.resourceId], [h.b.pipelineId]]);
    expect(await reads.listDeals(a, { contactId: theirs })).toMatchObject({ items: [] });
    await reads.listBookings(a, {}); await reads.listThreads(a, {}); await reads.homeResults(a, { zone: "UTC" });
    expect(await reads.listContacts({ ...a, tenantId: h.b.tenantId }, {}).catch(errCode)).toBe("Unauthenticated");
  });

  it("makes revoke wait for an in-flight read holding the lock, then refuses the next read", async () => {
    const [{ token, principal }, g] = [await h.mint(["contacts:read"]), gate()];
    const slow = createTokenReads({
      ...h.deps(), db: watchedDb(h.deps().db, async (sql) => { if (/FROM crm_contacts/i.test(sql)) { g.reached(); await g.wait; } }),
    });
    const inFlight = slow.listContacts(principal, {});
    await g.arrived;
    let revoked = false;
    const revoking = h.admin(h.a).revokeToken(token.id, {}, randomUUID()).then(() => { revoked = true; });
    await waitFor(async () => Number((await h.database.pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' "
      + "AND query ILIKE '%automation_tokens%' AND query ILIKE '%FOR UPDATE%'")).rows[0]!.n) > 0, "revoke waiting on token lock");
    expect(revoked).toBe(false);
    g.release();
    expect((await inFlight).items).toBeInstanceOf(Array);
    await revoking;
    expect(await createTokenReads(h.deps()).listContacts(principal, {}).catch(errCode)).toBe("Unauthenticated");
  });
});

describe("usage record (H-8, H-11)", () => {
  it("aggregates hourly usage, enforces 168h window, owner-only reads, RLS, monotonicity and FK", async () => {
    const { token, principal } = await h.mint(["contacts:read"]);
    await usage(principal);
    await Promise.all([
      usage(principal, { requests: 1, reads: 0, proposals: 1, refusals: 0 }),
      usage(principal, { requests: 1, reads: 0, proposals: 0, refusals: 1 }),
    ]);
    expect([await h.admin(h.b).tokenUsage(token.id).catch(errCode),
      await h.admin(h.a, h.a.staffId).tokenUsage(token.id).catch(errCode)]).toEqual(["NotFound", "TenantDenied"]);
    await seedUsage(principal.tenantId, token.id, new Date(START + HOUR), 7);
    try {
      expect((await h.admin(h.a).tokenUsage(token.id)).totals).toEqual({ requests: 3, reads: 1, proposals: 1, refusals: 1 });
      h.clock.set(START + 167 * HOUR);
      expect((await h.admin(h.a).tokenUsage(token.id)).hours.map((r) => r.hour)).toContain(new Date(START).toISOString());
      h.clock.set(START + 168 * HOUR);
      const edge = await h.admin(h.a).tokenUsage(token.id);
      expect(edge.hours.map((r) => r.hour)).not.toContain(new Date(START).toISOString());
      expect(edge.hours.map((r) => r.hour)).toContain(new Date(START + HOUR).toISOString());
      expect(edge.totals.requests).toBe(7);
      h.clock.advance(8 * DAY);
      expect((await h.admin(h.a).tokenUsage(token.id)).hours).toEqual([]);
    } finally { h.clock.set(START); }

    const db = h.deps().db;
    const read = (tid: string) => db.tenant(tid, async (tx) =>
      (await tx.query("SELECT * FROM automation_token_usage WHERE token_id=$1", [token.id])).rows);
    expect([(await read(h.a.tenantId)).length, await read(h.b.tenantId)]).toEqual([2, []]);
    expect(await db.tenant(h.b.tenantId, async (tx) =>
      (await tx.query("UPDATE automation_token_usage SET requests=requests+1 WHERE token_id=$1", [token.id])).rowCount)).toBe(0);
    for (const [tid, sql, p] of [
      [h.b.tenantId, "DELETE FROM automation_token_usage WHERE token_id=$1", [token.id]],
      [h.b.tenantId, "INSERT INTO automation_token_usage (tenant_id, token_id, hour) VALUES ($1,$2,$3)",
        [h.a.tenantId, token.id, new Date(START + 5 * HOUR)]],
      [h.a.tenantId, "UPDATE automation_token_usage SET hour=hour+interval '1 hour' WHERE token_id=$1", [token.id]],
    ] as const) await expect(db.tenant(tid, (tx) => tx.query(sql, [...p]))).rejects.toMatchObject({ code: "42501" });
    for (const col of ["requests", "reads", "proposals", "refusals"])
      await expect(db.tenant(h.a.tenantId, (tx) => tx.query(
        `UPDATE automation_token_usage SET ${col}=${col}-1 WHERE token_id=$1`, [token.id]))).rejects.toMatchObject({ code: "23514" });
    await db.tenant(h.a.tenantId, (tx) => tx.query(
      "UPDATE automation_token_usage SET requests=requests+4 WHERE token_id=$1 AND hour=$2", [token.id, new Date(START)]));
    expect(await h.rows("SELECT requests, reads, proposals, refusals FROM automation_token_usage WHERE token_id=$1 AND hour=$2",
      [token.id, new Date(START)])).toEqual([{ requests: 7, reads: 1, proposals: 1, refusals: 1 }]);
    await expect(db.tenant(h.b.tenantId, (tx) => tx.query(
      "INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests) VALUES ($1,$2,$3,1)",
      [h.b.tenantId, token.id, new Date(Math.floor(START / HOUR) * HOUR)]))).rejects.toMatchObject({ code: "23503" });
    expect(await h.rows("SELECT 1 FROM automation_token_usage WHERE tenant_id=$1", [h.b.tenantId])).toEqual([]);
  });

  it("prunes rows older than 30 days in worker passes and bounded batches", async () => {
    const { token, principal } = await h.mint(["contacts:read"]);
    const [old, recent] = [new Date(START - (USAGE_RETENTION_DAYS + 2) * DAY), new Date(START - (USAGE_RETENTION_DAYS - 2) * DAY)];
    for (const hr of [old, new Date(old.getTime() + HOUR), recent]) await seedUsage(principal.tenantId, token.id, hr);
    await usage(principal, { requests: 1, reads: 0, proposals: 0, refusals: 0 });
    expect((await h.worker().runOnce()).usagePruned).toBeGreaterThanOrEqual(2);
    expect((await h.rows<{ hour: Date }>("SELECT hour FROM automation_token_usage WHERE token_id=$1 ORDER BY hour", [token.id]))
      .map((r) => r.hour.toISOString())).toEqual([recent.toISOString(), new Date(Math.floor(START / HOUR) * HOUR).toISOString()]);

    const bulk = (await h.mint(["contacts:read"])).token;
    await h.exec(`INSERT INTO automation_token_usage (tenant_id, token_id, hour, requests)
      SELECT $1, $2, $3::timestamptz - n * interval '1 hour', 1 FROM generate_series(0, 2499) n`, [principal.tenantId, bulk.id, old]);
    await seedUsage(principal.tenantId, bulk.id, recent);
    const left = async () =>
      (await h.rows<{ n: string }>("SELECT count(*) AS n FROM automation_token_usage WHERE token_id=$1", [bulk.id]))[0]!.n;
    const w = h.worker();
    expect([await w.pruneUsage(100), await left()]).toEqual([500, "2001"]);
    expect([await w.pruneUsage(1000), await left()]).toEqual([2000, "1"]);
    expect([await w.pruneUsage(), await left()]).toEqual([0, "1"]);
  });
});
