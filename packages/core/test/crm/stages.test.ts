// crm.md C-25..C-33: pipeline stage editor under the runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionError, type PipelineSummary } from "@zs/contracts";
import { createSession, type Session } from "../../src/index.js";
import { actionErr, createHarness, sqlErr, type Harness } from "./helpers.js";

const NOW_MS = Date.parse("2026-11-10T09:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
let h: Harness;
let owner: string;
let a: Session;
let b: Session;
let contactId: string;

const sessionFor = (actorId: string, tenantId = h.fixture.a.tenantId): Session =>
  createSession({ db: h.database.db, clock: { now: () => new Date(NOW_MS) }, generateId: randomUUID }, { tenantId, actorId });
const pipe = (names: string[], outcomes?: Record<string, "won" | "lost">, tenantId = h.fixture.a.tenantId) =>
  h.seedPipeline(tenantId, names, outcomes);
const names = (v: PipelineSummary) => v.stages.map((s) => s.name);
const view = async (id: string) => (await a.listPipelines()).find((item) => item.id === id)!;
const cs = (pid: string, body: unknown, key = randomUUID()) => a.createStage(pid, body, key);
const rs = (sid: string, body: unknown, key = randomUUID()) => a.renameStage(sid, body, key);
const ro = (pid: string, stageIds: string[], key = randomUUID()) => a.reorderStages(pid, { stageIds }, key);
const ar = (sid: string, moveDealsTo?: string, key = randomUUID()) =>
  a.archiveStage(sid, moveDealsTo ? { moveDealsTo } : {}, key);
const re = (sid: string, key = randomUUID()) => a.restoreStage(sid, key);
const mkDeal = async (pipelineId: string, stageId: string, title = "Deal") =>
  (await a.createDeal({ contactId, pipelineId, stageId, title }, randomUUID())).result;
const fail = async (p: Promise<unknown>, code: string, reason?: string) =>
  expect(await actionErr(p)).toMatchObject(reason ? { code, details: { reason } } : { code });
const stageRow = async (id: string) => (await h.fixture.service((tx) =>
  tx.query<{ position: number; archived_at: Date | null; name: string; outcome: string }>(
    "SELECT position,archived_at,name,outcome FROM crm_stages WHERE tenant_id=$1 AND id=$2", [h.fixture.a.tenantId, id]))).rows[0]!;
const eventsFor = async (actionId: string) => Number((await h.fixture.service((tx) => tx.query<{ n: string }>(
  "SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND action_id=$2", [h.fixture.a.tenantId, actionId]))).rows[0]!.n);

beforeAll(async () => {
  h = await createHarness();
  owner = await h.seedMember(h.fixture.a.tenantId, "owner", NOW_ISO);
  a = sessionFor(await h.seedMember(h.fixture.a.tenantId, "staff", NOW_ISO));
  b = sessionFor(await h.seedMember(h.fixture.b.tenantId, "owner", NOW_ISO), h.fixture.b.tenantId);
  contactId = (await a.upsertContact({ displayName: "Pat Customer", email: "pat@example.com" }, randomUUID())).result.contact.id;
});
afterAll(async () => { await h?.close(); });

describe("create, rename and reorder (C-27..C-29)", () => {
  it("creates, trims, defaults outcome to open, appends after archived, enforces dup/limit/validation", async () => {
    const p = await pipe(["New", "Won"], { Won: "won" });
    const done = await cs(p.pipelineId, { name: "  Proposal sent  ", outcome: "open" });
    expect([done.result.id, names(done.result), done.result.archivedStages, done.result.stages.map((s) => s.position)])
      .toEqual([p.pipelineId, ["New", "Won", "Proposal sent"], [], [0, 1, 2]]);
    expect(await eventsFor(done.actionId)).toBe(1);
    expect((await cs(p.pipelineId, { name: "Lost", outcome: "lost" })).result.stages.at(-1))
      .toMatchObject({ name: "Lost", outcome: "lost" });
    expect((await cs(p.pipelineId, { name: "Next" })).result.stages.at(-1)).toMatchObject({ name: "Next", outcome: "open" });
    await fail(cs(p.pipelineId, { name: "  nEW " }), "Conflict", "name_in_use");
    const bad = [{ name: "   " }, { name: "a\nb" }, { name: "x".repeat(101) }, { name: "ok", outcome: "maybe" }, { name: "ok", extra: 1 }];
    for (const body of bad) await fail(cs(p.pipelineId, body), "ValidationFailed");

    const q = await pipe(["A", "B", "C"]);
    await ar(q.stageIds[2]!);
    expect((await cs(q.pipelineId, { name: "C" })).result.stages.map((s) => [s.name, s.position]))
      .toEqual([["A", 0], ["B", 1], ["C", 3]]);

    const dup = await pipe(["New", "NEW", "Other"]);
    await fail(cs(dup.pipelineId, { name: "new" }), "Conflict", "name_in_use");
    await fail(rs(dup.stageIds[2]!, { name: "New" }), "Conflict", "name_in_use");
    await fail(ro(dup.pipelineId, []), "Conflict", "stage_set_changed");

    const full = await pipe(Array.from({ length: 30 }, (_, n) => `Stage ${n}`));
    await fail(cs(full.pipelineId, { name: "One more" }), "Conflict", "stage_limit");

    const cap = await pipe(["Live"]);
    await h.fixture.service((tx) => tx.query(
      "INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome,archived_at) " +
      "SELECT $1,gen_random_uuid(),$2,'Old '||n,n,'open',now() FROM generate_series(1,199) n", [h.fixture.a.tenantId, cap.pipelineId]));
    await fail(cs(cap.pipelineId, { name: "Too many" }), "Conflict", "stage_limit");
    expect((await view(cap.pipelineId)).archivedStages).toHaveLength(199);
  });

  it("renames, refuses live dup/archived, and reorders under unique positions", async () => {
    const p = await pipe(["New", "Won", "Gone"], { Won: "won" });
    expect((await rs(p.stageIds[1]!, { name: " Closed won " })).result.stages[1])
      .toMatchObject({ name: "Closed won", position: 1, outcome: "won" });
    expect(names((await rs(p.stageIds[1]!, { name: "Closed won" })).result)).toEqual(["New", "Closed won", "Gone"]);
    await fail(rs(p.stageIds[0]!, { name: "closed won" }), "Conflict", "name_in_use");
    await ar(p.stageIds[2]!);
    await fail(rs(p.stageIds[2]!, { name: "Back" }), "Conflict", "stage_archived");

    const r = await pipe(["A", "B", "C", "D"]);
    const other = await pipe(["X"]);
    await ar(r.stageIds[1]!);
    const [sa, sb, sc, sd] = r.stageIds;
    const done = await ro(r.pipelineId, [sd!, sa!, sc!]);
    expect(done.result.stages.map((s) => [s.name, s.position])).toEqual([["D", 0], ["A", 1], ["C", 2]]);
    expect(done.result.archivedStages.map((s) => [s.name, s.position])).toEqual([["B", 3]]);
    for (const ids of [[sa!], [sa!, sb!, sc!, sd!], [sa!, sc!, other.stageIds[0]!], [sa!, sc!, randomUUID()]]) {
      await fail(ro(r.pipelineId, ids), "Conflict", "stage_set_changed");
    }
    await fail(ro(r.pipelineId, [sa!, sa!]), "ValidationFailed");

    const long = await pipe(Array.from({ length: 12 }, (_, n) => `S${n}`));
    const rev = [...long.stageIds].reverse();
    expect((await ro(long.pipelineId, rev)).result.stages.map((s) => s.id)).toEqual(rev);
  });
});

describe("archive, restore, deals and reads (C-30..C-32)", () => {
  it("archives empty/busy stages, checks move destination, enforces last_stage, restores, and lists", async () => {
    const p = await pipe(["A", "B", "C"]);
    const other = await pipe(["X"]);
    const foreign = await pipe(["F"], undefined, h.fixture.b.tenantId);
    const done = await ar(p.stageIds[2]!);
    expect([names(done.result), done.result.archivedStages.map((s) => s.name)]).toEqual([["A", "B"], ["C"]]);
    expect((await stageRow(p.stageIds[2]!)).archived_at?.toISOString()).toBe(NOW_ISO);
    expect((await ar(p.stageIds[2]!)).result).toEqual(done.result);
    const listed = await view(p.pipelineId);
    expect([names(listed), listed.archivedStages.map((s) => s.name)]).toEqual([["A", "B"], ["C"]]);

    const one = await mkDeal(p.pipelineId, p.stageIds[1]!, "One");
    await mkDeal(p.pipelineId, p.stageIds[1]!, "Two");
    expect(await actionErr(ar(p.stageIds[1]!)))
      .toMatchObject({ code: "Conflict", details: { reason: "stage_has_deals", dealCount: 2 } });
    expect((await stageRow(p.stageIds[1]!)).archived_at).toBeNull();
    const badDst: Array<[string, string, string?]> = [
      [p.stageIds[1]!, "ValidationFailed"], [p.stageIds[2]!, "Conflict", "stage_archived"],
      [other.stageIds[0]!, "ValidationFailed"], [foreign.stageIds[0]!, "TenantDenied"], [randomUUID(), "TenantDenied"],
    ];
    for (const [to, code, reason] of badDst) await fail(ar(p.stageIds[1]!, to), code, reason);

    expect(names((await ar(p.stageIds[1]!, p.stageIds[0]!)).result)).toEqual(["A"]);
    const deals = (await a.listDeals({ pipelineId: p.pipelineId })).items;
    expect(deals.map((d) => d.stageId)).toEqual([p.stageIds[0], p.stageIds[0]]);
    expect([deals.find((d) => d.id === one.id)!.revision, deals.every((d) => d.updatedAt === NOW_ISO)]).toEqual([one.revision + 1, true]);

    await fail(ar(p.stageIds[0]!), "Conflict", "last_stage");
    const back = await re(p.stageIds[2]!);
    expect([names(back.result), back.result.archivedStages.map((s) => s.name)]).toEqual([["A", "C"], ["B"]]);
    expect((await re(p.stageIds[2]!)).result).toEqual(back.result);
    await cs(p.pipelineId, { name: "B" });
    await fail(re(p.stageIds[1]!), "Conflict", "name_in_use");

    const full = await pipe(Array.from({ length: 30 }, (_, n) => `S${n}`));
    await ar(full.stageIds[0]!);
    await cs(full.pipelineId, { name: "Extra" });
    await fail(re(full.stageIds[0]!), "Conflict", "stage_limit");
  });

  it("refuses archived stages for deals via API and DB triggers, and survives concurrent races", async () => {
    const p = await pipe(["New", "Busy", "Gone"]);
    const live = await mkDeal(p.pipelineId, p.stageIds[0]!);
    await ar(p.stageIds[2]!);
    await fail(a.createDeal({ contactId, pipelineId: p.pipelineId, stageId: p.stageIds[2]!, title: "X" }, randomUUID()),
      "Conflict", "stage_archived");
    const mv = (stageId: string) => a.moveDealStage(live.id, { pipelineId: p.pipelineId, stageId, expectedRevision: live.revision },
      randomUUID());
    await fail(mv(p.stageIds[2]!), "Conflict", "stage_archived");
    expect((await mv(p.stageIds[1]!)).result.stageId).toBe(p.stageIds[1]);

    const ins = "INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at) " +
      "VALUES ($1,$2,$3,$4,$5,'x',1,now(),now())";
    const arch = "UPDATE crm_stages SET archived_at=now() WHERE tenant_id=$1 AND id=$2";
    for (const run of [
      (q: string, ps: unknown[]) => h.fixture.service((tx) => tx.query(q, ps)),
      (q: string, ps: unknown[]) => h.fixture.a.run((tx) => tx.query(q, ps)),
    ]) {
      expect(await sqlErr(run(ins, [h.fixture.a.tenantId, randomUUID(), contactId, p.pipelineId, p.stageIds[2]!]))).toMatchObject({
        code: "23514", constraint: "crm_deals_stage_live",
      });
      expect(await sqlErr(run(arch, [h.fixture.a.tenantId, p.stageIds[1]!]))).toMatchObject({
        code: "23514", constraint: "crm_stages_archive_empty",
      });
    }

    for (let round = 0; round < 6; round += 1) {
      const r1 = await pipe(["New", "Target"]);
      const d = await mkDeal(r1.pipelineId, r1.stageIds[0]!);
      const res1 = await Promise.allSettled([
        a.moveDealStage(d.id, { pipelineId: r1.pipelineId, stageId: r1.stageIds[1]!, expectedRevision: d.revision }, randomUUID()),
        ar(r1.stageIds[1]!),
      ]);
      const st = await stageRow(r1.stageIds[1]!);
      if (st.archived_at !== null) expect((await a.listDeals({ pipelineId: r1.pipelineId })).items[0]!.stageId).not.toBe(r1.stageIds[1]);
      else expect(res1[1]!.status).toBe("rejected");
      for (const r of res1) if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(ActionError);
        expect(["stage_has_deals", "stage_archived"]).toContain((r.reason as ActionError).details?.reason);
      }

      const r2 = await pipe(["New", "Busy"]);
      await mkDeal(r2.pipelineId, r2.stageIds[1]!);
      const res2 = await Promise.allSettled([
        ar(r2.stageIds[1]!, r2.stageIds[0]!),
        a.createDeal({ contactId, pipelineId: r2.pipelineId, stageId: r2.stageIds[1]!, title: "Late" }, randomUUID()),
      ]);
      expect((await h.fixture.service((tx) => tx.query(
        "SELECT 1 FROM crm_deals d JOIN crm_stages s ON s.tenant_id=d.tenant_id AND s.id=d.stage_id " +
        "WHERE d.tenant_id=$1 AND d.pipeline_id=$2 AND s.archived_at IS NOT NULL",
        [h.fixture.a.tenantId, r2.pipelineId]))).rowCount).toBe(0);
      for (const r of res2) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ActionError);
    }
  });

  it("reports invalid_currency when moving a deal stored under a legacy currency check", async () => {
    const p = await pipe(["New", "Next"]);
    const d = await mkDeal(p.pipelineId, p.stageIds[0]!);
    const pool = h.database.pool;
    const orig = (await pool.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint " +
      "WHERE conrelid='public.crm_deals'::regclass AND conname='crm_deals_currency_code'")).rows[0].def as string;
    await pool.query("ALTER TABLE public.crm_deals DROP CONSTRAINT crm_deals_currency_code");
    await pool.query("UPDATE public.crm_deals SET value_minor=100,currency='ZZZ' WHERE tenant_id=$1 AND id=$2",
      [h.fixture.a.tenantId, d.id]);
    await pool.query("ALTER TABLE public.crm_deals ADD CONSTRAINT crm_deals_currency_code CHECK (currency <> 'ZZZ') NOT VALID");
    try {
      await fail(ar(p.stageIds[0]!, p.stageIds[1]!), "Conflict", "invalid_currency");
    } finally {
      await pool.query("ALTER TABLE public.crm_deals DROP CONSTRAINT crm_deals_currency_code");
      await pool.query("UPDATE public.crm_deals SET currency=NULL,value_minor=NULL WHERE tenant_id=$1 AND id=$2",
        [h.fixture.a.tenantId, d.id]);
      await pool.query(`ALTER TABLE public.crm_deals ADD CONSTRAINT crm_deals_currency_code ${orig}`);
    }
  });
});

describe("idempotency, permissions and two tenants (C-25, C-33)", () => {
  it("replays create/rename/reorder/archive/restore and refuses mismatched idempotency keys", async () => {
    const p = await pipe(["A", "B", "C"]);
    const [ck, rk, ok, ak, rsk] = Array.from({ length: 5 }, randomUUID);
    const c1 = await cs(p.pipelineId, { name: "D" }, ck!);
    expect((await cs(p.pipelineId, { name: "D" }, ck!)).actionId).toBe(c1.actionId);
    await fail(cs(p.pipelineId, { name: "E" }, ck!), "IdempotencyConflict");
    const r1 = await rs(p.stageIds[0]!, { name: "A2" }, rk!);
    await rs(p.stageIds[0]!, { name: "A3" });
    expect((await rs(p.stageIds[0]!, { name: "A2" }, rk!)).actionId).toBe(r1.actionId);
    expect((await stageRow(p.stageIds[0]!)).name).toBe("A3");
    const order = [p.stageIds[2]!, p.stageIds[1]!, p.stageIds[0]!, c1.result.stages.at(-1)!.id];
    const o1 = await ro(p.pipelineId, order, ok!);
    await ro(p.pipelineId, [...order].reverse());
    expect((await ro(p.pipelineId, order, ok!)).actionId).toBe(o1.actionId);
    expect((await view(p.pipelineId)).stages.map((s) => s.id)).toEqual([...order].reverse());
    const a1 = await ar(p.stageIds[1]!, undefined, ak!);
    const rs1 = await re(p.stageIds[1]!, rsk!);
    expect((await ar(p.stageIds[1]!, undefined, ak!)).actionId).toBe(a1.actionId);
    await ar(p.stageIds[1]!);
    expect((await re(p.stageIds[1]!, rsk!)).actionId).toBe(rs1.actionId);
    expect((await stageRow(p.stageIds[1]!)).archived_at).not.toBeNull();
  });

  it("denies non-members and tenant B across all mutations, allows owner, blocks runtime/service abuses", async () => {
    const p = await pipe(["A", "B"]);
    const theirs = await pipe(["X"], undefined, h.fixture.b.tenantId);
    for (const s of [sessionFor(randomUUID()), b]) {
      for (const fn of [
        () => s.createStage(p.pipelineId, { name: "C" }, randomUUID()),
        () => s.renameStage(p.stageIds[0]!, { name: "Z" }, randomUUID()),
        () => s.reorderStages(p.pipelineId, { stageIds: [p.stageIds[1]!, p.stageIds[0]!] }, randomUUID()),
        () => s.archiveStage(p.stageIds[0]!, {}, randomUUID()),
        () => s.restoreStage(p.stageIds[0]!, randomUUID()),
      ]) await fail(fn(), "TenantDenied");
    }
    expect((await b.listPipelines()).some((item) => item.id === p.pipelineId)).toBe(false);
    expect(names((await sessionFor(owner).createStage(p.pipelineId, { name: "C" }, randomUUID())).result)).toEqual(["A", "B", "C"]);

    await mkDeal(p.pipelineId, p.stageIds[1]!);
    await fail(ar(p.stageIds[1]!, theirs.stageIds[0]!), "TenantDenied");
    const hacked = await h.fixture.a.run((tx) => tx.query("UPDATE crm_stages SET name='Hacked' WHERE id=$1", [theirs.stageIds[0]!]));
    expect(hacked.rowCount).toBe(0);
    for (const fn of [
      () => h.fixture.a.run((tx) => tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,'Z',9)",
        [h.fixture.b.tenantId, randomUUID(), theirs.pipelineId])),
      () => h.fixture.a.run((tx) => tx.query("DELETE FROM crm_stages WHERE id=$1", [p.stageIds[0]!])),
      () => h.fixture.a.run((tx) => tx.query("UPDATE crm_stages SET outcome='won' WHERE id=$1", [p.stageIds[0]!])),
      () => h.fixture.a.run((tx) => tx.query("UPDATE crm_stages SET pipeline_id=$2 WHERE id=$1", [p.stageIds[0]!, theirs.pipelineId])),
      () => h.fixture.service((tx) => tx.query(
        "DELETE FROM crm_stages WHERE tenant_id=$1 AND id=$2", [h.fixture.a.tenantId, p.stageIds[1]!])),
    ]) expect(await sqlErr(fn())).toMatchObject({ code: "42501" });
    expect((await stageRow(p.stageIds[0]!)).outcome).toBe("open");
  });
});
