// M3b source records (approvals.md F-1..F-8) under zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NotFound, TenantDenied, ValidationFailed } from "@zs/contracts";
import { createSession, requireFresh } from "../src/index.js";
import { createTestEnv, type TestEnv } from "./kit.js";
import { inLosAngeles } from "./zoned.js";

const START = Date.parse("2026-10-19T08:00:00.000Z"), at = (m: number) => new Date(START + m * 60_000).toISOString();
let env: TestEnv, owner: string, staff: string, cid: string, intakeId: string;
const s = (a = owner, t = env.a) => env.session(t, a);
const mkC = async () => (await s().upsertContact({ displayName: "M", email: `${randomUUID()}@h.example` }, randomUUID())).result.contact.id;
const obs = (body: object, a = owner, t = env.a, k = randomUUID()) => s(a, t).observeSource(body, k);

beforeAll(async () => {
  env = await createTestEnv("2026-10-19T08:00:00.000Z");
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
  cid = await mkC();
  const pageId = randomUUID();
  intakeId = randomUUID();
  await env.service(async (tx) => {
    await tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,created_at) VALUES ($1,$2,'Book',true,$3)",
      [env.a, pageId, new Date(START)]);
    await tx.query("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,created_at) "
      + "VALUES ($1,$2,$3,'Ada','ada@h.example',$4)", [env.a, intakeId, pageId, new Date(START)]);
  });
});
afterAll(async () => { await env?.close(); });
beforeEach(() => { env.setNow(START + 86_400_000); });

describe("source records (F-1..F-8)", () => {
  it("keeps newest, replays/conflicts key, serializes races, keeps updated_at >= recorded_at", async () => {
    const sub = { type: "contact" as const, id: await mkC() };
    const f = await obs({ subject: sub, source: "website", sourceRef: "p1", observedAt: at(10) });
    expect(f.result).toMatchObject({ applied: true, record: { tenantId: env.a, subject: sub, source: "website",
      sourceRef: "p1", observedAt: at(10), freshUntil: null, fresh: true, revision: 1, recordedBy: owner } });
    const n = await obs({ subject: sub, source: "website", observedAt: at(20), freshForMinutes: 60 }, staff);
    expect(n.result).toMatchObject({ applied: true, record: { id: f.result.record.id, observedAt: at(20),
      freshUntil: at(80), sourceRef: null, revision: 2, recordedBy: owner } });
    for (const o of [at(20), at(15)])
      expect((await obs({ subject: sub, source: "website", sourceRef: "late", observedAt: o })).result)
        .toEqual({ applied: false, record: n.result.record });
    expect((await obs({ subject: sub, source: "import" })).result.record)
      .toMatchObject({ source: "import", observedAt: new Date(env.getNow()).toISOString(), revision: 1 });
    expect((await s().listSources({ subjectType: "contact", subjectId: sub.id })).items.map((r) => r.source))
      .toEqual(["import", "website"]);

    const key = randomUUID(), ks = { type: "contact" as const, id: await mkC() };
    const orig = await obs({ subject: ks, source: "owner", observedAt: at(5) }, owner, env.a, key);
    env.advance(60_000);
    expect(await obs({ subject: ks, source: "owner", observedAt: at(5) }, owner, env.a, key)).toEqual(orig);
    await expect(obs({ subject: ks, source: "owner", observedAt: at(6) }, owner, env.a, key))
      .rejects.toMatchObject({ code: "IdempotencyConflict" });

    const rs = { type: "contact" as const, id: await mkC() };
    const raced = await Promise.all([1, 2, 3, 4].map((m) => obs({ subject: rs, source: "google_calendar", observedAt: at(m) })));
    const [st] = (await s().listSources({ subjectType: "contact", subjectId: rs.id })).items;
    expect([new Set(raced.map((r) => r.result.record.id)).size, st!.observedAt, st!.revision])
      .toEqual([1, at(4), raced.filter((r) => r.result.applied).length]);

    const ord = { type: "contact" as const, id: await mkC() };
    env.setNow(START + 11_000);
    const b = await obs({ subject: ord, source: "website", observedAt: at(0) });
    env.setNow(START + 10_000);
    await obs({ subject: ord, source: "website", observedAt: new Date(START + 8_000).toISOString() });
    const row = await env.one<{ recorded_at: Date; updated_at: Date }>(
      "SELECT recorded_at, updated_at FROM source_records WHERE id=$1", [b.result.record.id]);
    expect([row.updated_at.getTime(), row.recorded_at.getTime()]).toEqual([START + 11_000, START + 11_000]);
  });

  it("rejects bad inputs/bounds/years, preserves pre-1883 in LA, checks freshness/permissions/RLS", async () => {
    const sub = { type: "contact" as const, id: cid };
    await expect(obs({ subject: sub, source: "owner", observedAt: new Date(env.getNow() + 1).toISOString() }))
      .rejects.toBeInstanceOf(ValidationFailed);
    for (const body of [{ subject: sub, source: "Website" }, { subject: sub, source: "a".repeat(64) },
      { subject: sub, source: "owner", freshForMinutes: 0 }, { subject: sub, source: "owner", freshForMinutes: 525_601 },
      { subject: sub, source: "owner", sourceRef: "" }, { subject: { type: "tenant", id: env.a }, source: "owner" },
      { subject: sub, source: "owner", sourceRecordId: randomUUID() }])
      await expect(obs(body)).rejects.toMatchObject({ code: "ValidationFailed" });

    const bnd = { type: "contact" as const, id: await mkC() }, last = "9999-12-31T23:59:59.999Z";
    const bef = await env.count("SELECT 1 FROM actions WHERE tenant_id=$1", [env.a]);
    for (const observedAt of ["0000-01-01T00:00:00.000Z", "0000-02-29T12:34:56.789Z"])
      await expect(obs({ subject: bnd, source: "website", observedAt })).rejects.toMatchObject({ code: "ValidationFailed" });
    env.setNow(last);
    for (const extra of [{ observedAt: last, freshForMinutes: 1 }, { freshForMinutes: 1 }])
      await expect(obs({ subject: bnd, source: "website", ...extra })).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(await env.count("SELECT 1 FROM actions WHERE tenant_id=$1", [env.a])).toBe(bef);
    expect((await obs({ subject: bnd, source: "website", observedAt: last })).result.record)
      .toMatchObject({ observedAt: last, freshUntil: null, recordedAt: last });

    await inLosAngeles(env.database, async (db) => {
      const sess = createSession({ ...env.deps(), db }, { tenantId: env.a, actorId: owner });
      for (const observedAt of ["0001-01-01T00:00:00.000Z", "2024-02-29T12:34:56.789Z"]) {
        const x = { type: "contact" as const, id: await mkC() };
        const out = await sess.observeSource({ subject: x, source: "website", observedAt, freshForMinutes: 1 }, randomUUID());
        expect(out.result.record).toMatchObject({ observedAt, freshUntil: new Date(Date.parse(observedAt) + 60_000).toISOString() });
        const row = await env.one<{ o: string }>(
          "SELECT to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\" BC') AS o FROM source_records WHERE id=$1",
          [out.result.record.id]);
        expect(row.o).toBe(`${observedAt} AD`);
      }
    });

    const fSub = { type: "contact" as const, id: await mkC() };
    const read = (ms: number, source?: string) =>
      env.database.db.tenant(env.a, (tx) => requireFresh(tx, env.a, fSub, new Date(ms), source ? { source } : undefined));
    await expect(read(START)).rejects.toMatchObject({ details: { reason: "stale_source" } });
    env.setNow(START + 30 * 60_000);
    await obs({ subject: fSub, source: "website", observedAt: at(0), freshForMinutes: 60 });
    await expect(read(START + 60 * 60_000 - 1)).resolves.toMatchObject({ source: "website", fresh: true });
    await expect(read(START + 60 * 60_000)).rejects.toMatchObject({ code: "Conflict", details: { reason: "stale_source" } });
    env.setNow(START + 60 * 60_000);
    expect((await s().listSources({ subjectType: "contact", subjectId: fSub.id })).items[0]!.fresh).toBe(false);
    env.setNow(START + 90 * 60_000);
    await obs({ subject: fSub, source: "owner" });
    await expect(read(env.getNow())).resolves.toMatchObject({ source: "owner", freshUntil: null });
    await expect(read(env.getNow(), "website")).rejects.toMatchObject({ details: { reason: "stale_source" } });

    await expect(obs({ subject: sub, source: "owner" }, staff)).resolves.toBeDefined();
    await expect(obs({ subject: { type: "intake_item", id: intakeId }, source: "website" }, staff)).rejects.toBeInstanceOf(TenantDenied);
    await expect(s(staff).listSources({ subjectType: "intake_item", subjectId: intakeId })).rejects.toBeInstanceOf(TenantDenied);
    await expect(obs({ subject: { type: "intake_item", id: intakeId }, source: "website" })).resolves.toMatchObject({
      result: { applied: true } });
    await expect(obs({ subject: sub, source: "owner" }, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    const ownerB = (await env.addMember(env.b, "owner")).userId;
    for (const x of [sub, { type: "deal" as const, id: randomUUID() }])
      await expect(obs({ subject: x, source: "owner" }, ownerB, env.b)).rejects.toBeInstanceOf(TenantDenied);
    await expect(s(ownerB, env.b).listSources({ subjectType: "contact", subjectId: cid })).rejects.toBeInstanceOf(NotFound);
    await expect(s().listSources({ subjectType: "booking", subjectId: randomUUID() })).rejects.toBeInstanceOf(NotFound);
    await obs({ subject: sub, source: "fixed" });
    for (const sql of ["DELETE FROM source_records WHERE subject_id=$1",
      "UPDATE source_records SET subject_id=gen_random_uuid() WHERE subject_id=$1",
      "UPDATE source_records SET recorded_by=gen_random_uuid() WHERE subject_id=$1",
      "UPDATE source_records SET source='other' WHERE subject_id=$1"])
      await expect(env.fixture.a.run((tx) => tx.query(sql, [cid])), sql).rejects.toMatchObject({ code: "42501" });
    await expect(env.fixture.b.run((tx) => tx.query("SELECT * FROM source_records WHERE subject_id=$1", [cid])))
      .resolves.toMatchObject({ rowCount: 0 });
  });
});
