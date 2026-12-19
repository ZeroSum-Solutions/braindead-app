// Document intake (DL-3..DL-16): PDF upload, worker diff, owner approval apply, sweep, two tenants.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ActionError, CATALOG_INTAKE_APPLY_ACTION, CATALOG_INTAKE_UPLOAD_ACTION, Conflict, DOCUMENT_INTAKE_JOB_TARGET,
  INTAKE_LEASE_MS, INTAKE_MAX_BYTES, IdempotencyConflict, NotFound, Refused, TenantDenied, idempotencyKeySchema,
} from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import {
  FAKE_PRICE_LIST, InMemoryIntakeFileStore, createDocumentIntakeSession, createFakeDoclingPort,
  intakeFilePath, intakeJobId, memberDispatch, runDocumentIntakeWorker,
} from "../src/index.js";
import { DAY, errReason, mkCmd, openTwoTenant, rejected } from "./edge-helpers.js";

const START = Date.parse("2026-10-24T09:00:00.000Z");
const PDF = readFileSync(new URL("./fixtures/document-intake/price-list.pdf", import.meta.url));
const pdfVar = (n: number) => Buffer.concat([PDF, Buffer.from(`\n% variant ${n}\n`)]);
const isVal = (e: unknown) => (e as { code?: string }).code === "ValidationFailed";
const store = new InMemoryIntakeFileStore(), port = createFakeDoclingPort();

let env: Awaited<ReturnType<typeof openTwoTenant>>, ownerA: string, staffA: string, ownerB: string, reviewJob: string;
const intake = () => createDocumentIntakeSession(env.deps(), { store });
const mem = (a: string, t = env.a) => intake().forMember({ tenantId: t, actorId: a });
const up = (bytes: Uint8Array, actor = ownerA, key = randomUUID(), x: { filename?: string; contentType?: string; tenant?: string } = {}) =>
  mem(actor, x.tenant ?? env.a).upload(
    { bytes, filename: x.filename ?? "spring-prices.pdf", contentType: x.contentType ?? "application/pdf" }, key);
const det = (id: string, actor = ownerA, t = env.a) => mem(actor, t).get(id);
const runW = (timeoutMs?: number) => runDocumentIntakeWorker({ api: intake().worker, port, ...(timeoutMs ? { timeoutMs } : {}) });
const cat = (t = env.a) => env.rows<{ id: string; sku: string; price_minor: string; revision: number }>(
  "SELECT id,sku,price_minor::text,revision FROM catalog_items WHERE tenant_id=$1 ORDER BY sku", [t]);
const intakeOne = async (b: Buffer) => { const q = await up(b); expect((await runW())?.job.id).toBe(q.jobId); return q.jobId; };
const shaPath = (k: string, b: Buffer) =>
  intakeFilePath(env.a, intakeJobId(env.a, k), createHash("sha256").update(b).digest("hex"));

beforeAll(async () => {
  env = await openTwoTenant(START);
  ownerA = (await env.addMember(env.a, "owner")).userId;
  staffA = (await env.addMember(env.a, "staff")).userId;
  ownerB = (await env.addMember(env.b, "owner")).userId;
  await env.service((tx) => tx.query(
    "INSERT INTO catalog_items (tenant_id,id,sku,title,description,price_minor,currency,attributes,active,revision,created_at,updated_at)"
    + " VALUES ($1,$2,'HR-2002','Wool scarf','Hand finished',3500,'USD','{\"Color\":\"Grey\"}'::jsonb,true,1,$3,$3)",
    [env.a, randomUUID(), new Date(START)]));
});
afterAll(() => env?.close());

describe("document intake (DL-3..DL-16)", () => {
  it("checks fixture, rejects bad uploads, replays, rejects reused keys and keeps losing race PDF (ZSB-13)", async () => {
    expect([PDF.subarray(0, 5).toString("latin1"), PDF.byteLength < 4096]).toEqual(["%PDF-", true]);
    expect(await port.extract({ tenantId: env.a, jobId: randomUUID(), fileSha256: "0".repeat(64), bytes: PDF, maxPages: 50 }))
      .toEqual(FAKE_PRICE_LIST);
    port.calls.length = 0;
    expect(idempotencyKeySchema.safeParse("document-intake:abc:1").success).toBe(false);

    const n0 = store.objects.size;
    expect(await rejected(up(PDF, staffA))).toBeInstanceOf(TenantDenied);
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    expect(await rejected(up(PDF, ownerA, randomUUID(), { filename: "a.docx", contentType: docx }))).toSatisfy(isVal);
    expect(await rejected(up(Buffer.from("MZ not a pdf at all")))).toSatisfy(isVal);
    expect(await rejected(up(new Uint8Array(INTAKE_MAX_BYTES + 1)))).toBeInstanceOf(Refused);
    expect(store.objects.size).toBe(n0);
    expect(await env.count("SELECT count(*) AS n FROM document_intake_jobs WHERE tenant_id=$1", [env.a])).toBe(0);

    const k1 = randomUUID(), b1 = pdfVar(0);
    const f1 = await up(b1, ownerA, k1, { filename: "retry.pdf", contentType: "application/pdf; charset=binary" });
    expect(await up(b1, ownerA, k1, { filename: "retry.pdf" })).toEqual(f1);
    expect(store.objects.has(intakeFilePath(env.a, f1.jobId, createHash("sha256").update(b1).digest("hex")))).toBe(true);
    expect(await env.count("SELECT count(*) AS n FROM document_intake_jobs WHERE tenant_id=$1 AND id=$2", [env.a, f1.jobId])).toBe(1);
    expect((await runW())?.outcome?.status).toBe("review"); await mem(ownerA).discard(f1.jobId, randomUUID());

    const k2 = randomUUID();
    await env.session(ownerA).upsertContact({ displayName: "Key holder", email: "key-holder@example.com" }, k2);
    const put = vi.spyOn(store, "put");
    try { expect(await rejected(up(pdfVar(80), ownerA, k2))).toBeInstanceOf(IdempotencyConflict); expect(put).not.toHaveBeenCalled(); }
    finally { put.mockRestore(); }

    let calls = 0;
    const tenant: ScopedDatabase["tenant"] = (id, work, opts) =>
      ++calls === 3 ? Promise.reject(new Error("dispatch broke")) : env.database.db.tenant(id, work, opts);
    const broken = createDocumentIntakeSession({ ...env.deps(), db: Object.assign(Object.create(env.database.db), { tenant }) }, { store })
      .forMember({ tenantId: env.a, actorId: ownerA });
    const k3 = randomUUID(), b3 = pdfVar(83), payload = { bytes: b3, filename: "race.pdf", contentType: "application/pdf" };
    let loser: unknown; const winStore = new InMemoryIntakeFileStore();
    winStore.put = async (at, data) => { await store.put(at, data); loser = await rejected(broken.upload(payload, k3)); };
    const queued = await createDocumentIntakeSession(env.deps(), { store: winStore })
      .forMember({ tenantId: env.a, actorId: ownerA }).upload(payload, k3);
    expect(loser).toMatchObject({ message: "dispatch broke" });
    expect(store.deleted).not.toContain(shaPath(k3, b3));
    expect(store.objects.get(shaPath(k3, b3))).toEqual(new Uint8Array(b3));
    const run = await runW(); expect([run?.job.id, run?.outcome?.status]).toEqual([queued.jobId, "review"]);
    await mem(ownerA).discard(queued.jobId, randomUUID());
  });

  it("builds diff with provenance, replays result, enforces limits and handles leases", async () => {
    reviewJob = await intakeOne(pdfVar(1));
    const job = await det(reviewJob), byOp = Object.fromEntries(job.rows.map((r) => [r.diffOp, r]));
    expect(job).toMatchObject({
      status: "review", pageCount: 2, parserVersion: "fake-docling-1", counts: { insert: 1, update: 1, unchanged: 0, invalid: 1 },
    });
    expect(byOp.insert!.proposed).toMatchObject({ sku: "HR-1001", title: "Linen shirt", priceMinor: 4500, attributes: { Color: "Sand" } });
    expect(byOp.update!.changedFields).toContain("priceMinor");
    expect([byOp.update!.current!.priceMinor, byOp.update!.proposed!.priceMinor]).toEqual([3500, 3850]);
    expect(byOp.invalid!).toMatchObject({ invalidReason: "missing_key", included: false, pageNo: 2 });
    expect(job.rows.every((r) => r.pageNo >= 1 && r.pageNo <= 2 && r.bbox.length === 4 && r.sourceSnippet.length > 0)).toBe(true);
    expect((await cat()).map((i) => [i.sku, i.price_minor, i.revision])).toEqual([["HR-2002", "3500", 1]]);

    const [cl] = await env.rows<{ lease_token: string }>("SELECT lease_token FROM document_intake_jobs WHERE id=$1", [reviewJob]);
    expect(await intake().worker.result(reviewJob, cl!.lease_token, FAKE_PRICE_LIST))
      .toMatchObject({ status: "review", counts: { insert: 1, update: 1, unchanged: 0, invalid: 1 } });
    expect(await env.count("SELECT count(*) AS n FROM document_intake_rows WHERE tenant_id=$1 AND job_id=$2", [env.a, reviewJob])).toBe(3);
    expect(errReason(await rejected(intake().worker.file(reviewJob, cl!.lease_token)))).toBe("lease_lost");

    const w = intake().worker, a = await up(pdfVar(32)), ca = (await w.claim())!;
    expect(await w.result(ca.id, ca.leaseToken, { ...FAKE_PRICE_LIST, pageCount: 51 }))
      .toMatchObject({ status: "failed", failureReason: "too_many_pages" });
    const b = await up(pdfVar(33)), cb = (await w.claim())!;
    const dirty = { ...FAKE_PRICE_LIST, tables: [{ headers: ["Item No"],
      rows: [{ cells: ["HR-9\u0000"], pageNo: 1, bbox: [0.1, 0.1, 0.9, 0.2], snippet: "x" }] }] };
    expect(await rejected(w.result(cb.id, cb.leaseToken, dirty))).toSatisfy(isVal);
    expect(await det(b.jobId)).toMatchObject({ status: "failed", failureReason: "invalid_result", rows: [] });
    expect(await env.count("SELECT count(*) AS n FROM document_intake_rows WHERE tenant_id=$1 AND job_id=ANY($2::uuid[])",
      [env.a, [a.jobId, b.jobId]])).toBe(0);

    const q1 = await up(pdfVar(40)), c1 = (await w.claim())!;
    expect([c1.id, c1.attempt, await w.claim()]).toEqual([q1.jobId, 1, null]);
    env.clk.add(INTAKE_LEASE_MS + 1000); const c2 = (await w.claim())!;
    expect([c2.id, c2.attempt, c2.leaseToken !== c1.leaseToken]).toEqual([q1.jobId, 2, true]);
    expect(errReason(await rejected(w.result(c1.id, c1.leaseToken, FAKE_PRICE_LIST)))).toBe("lease_lost");
    env.clk.add(INTAKE_LEASE_MS + 1000); expect((await w.claim())!.attempt).toBe(3);
    env.clk.add(INTAKE_LEASE_MS + 1000); expect(await w.claim()).toBeNull();
    expect(await det(q1.jobId)).toMatchObject({ status: "failed", failureReason: "worker_error" });

    const q2 = await up(pdfVar(70)), held = (await w.claim())!;
    expect((await w.file(held.id, held.leaseToken)).byteLength).toBeGreaterThan(0);
    env.clk.add(INTAKE_LEASE_MS + 1000);
    for (const fn of [
      () => w.file(held.id, held.leaseToken), () => w.result(held.id, held.leaseToken, FAKE_PRICE_LIST),
      () => w.fail(held.id, held.leaseToken, { reason: "worker_error" }),
    ]) expect(errReason(await rejected(fn()))).toBe("lease_lost");
    expect((await det(q2.jobId)).status).toBe("claimed");
    const ag = (await w.claim())!; expect([ag.id, ag.attempt]).toEqual([q2.jobId, 2]);
    const res = await w.result(ag.id, ag.leaseToken, FAKE_PRICE_LIST); expect(res.status).toBe("review");
    env.clk.add(INTAKE_LEASE_MS + 1000); expect(await w.result(ag.id, ag.leaseToken, FAKE_PRICE_LIST)).toEqual(res);
    await mem(ownerA).discard(q2.jobId, randomUUID());
  });

  it.each([
    ["too_many_pages", "too_many_pages", 10, undefined], ["timeout", "timeout", 20, undefined],
    ["crash", "worker_error", 30, undefined], ["hang", "timeout", 40, 25],
  ] as const)("mode %s fails job %s with no rows", async (mode, exp, n, tmo) => {
    port.mode = mode;
    try {
      const q = await up(pdfVar(n)), run = await runW(tmo);
      expect(run?.outcome).toMatchObject({ jobId: q.jobId, status: "failed", failureReason: exp });
      const job = await det(q.jobId);
      expect(job).toMatchObject({ status: "failed", failureReason: exp, rows: [] });
      expect(job.finishedAt).not.toBeNull();
    } finally { port.mode = "ok"; }
  });

  it("gates apply behind owner approval, handles target drift, sweeps after 30d and isolates tenants", async () => {
    const fakeId = randomUUID();
    expect(await rejected(env.session(ownerA).requestApproval({
      action: { actionType: CATALOG_INTAKE_UPLOAD_ACTION, target: { type: DOCUMENT_INTAKE_JOB_TARGET, id: fakeId },
        payload: { jobId: fakeId, targetKind: "catalog", source: "upload",
          filename: "x.pdf", fileSha256: "a".repeat(64), byteLength: 100 } },
      summary: "Upload without bytes", expiresInMinutes: 60,
    }, randomUUID()))).toBeDefined();
    expect(await env.count("SELECT count(*) AS n FROM approvals WHERE tenant_id=$1 AND action_type=$2",
      [env.a, CATALOG_INTAKE_UPLOAD_ACTION])).toBe(0);

    const job = await det(reviewJob), ins = job.rows.find((r) => r.diffOp === "insert")!;
    const upd = job.rows.find((r) => r.diffOp === "update")!, inv = job.rows.find((r) => r.diffOp === "invalid")!;
    const applyCmd = mkCmd(env.a, CATALOG_INTAKE_APPLY_ACTION, DOCUMENT_INTAKE_JOB_TARGET, reviewJob,
      { jobId: reviewJob, includedRowIds: [ins.id], diffDigest: job.diffDigest! });
    expect(await rejected(memberDispatch(env.deps(), { tenantId: env.a, actorId: ownerA })(applyCmd as never)))
      .toBeInstanceOf(TenantDenied);
    expect(await rejected(mem(staffA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [ins.id] }, randomUUID())))
      .toBeInstanceOf(TenantDenied);
    for (const ids of [[inv.id], [randomUUID()], []]) {
      expect(await rejected(mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: ids }, randomUUID())))
        .toSatisfy(isVal);
    }
    expect(errReason(await rejected(mem(ownerA).proposeApply(reviewJob, { diffDigest: "f".repeat(64), includedRowIds: [ins.id] },
      randomUUID())))).toBe("intake_changed");
    expect(await cat()).toHaveLength(1);

    const prop = await mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [ins.id] }, randomUUID());
    expect([prop.result.actionType, prop.result.summary.includes("Add 1 and change 0")]).toEqual([CATALOG_INTAKE_APPLY_ACTION, true]);
    expect((await env.session(ownerA).approveApproval(prop.result.id, {}, randomUUID())).execution.result)
      .toEqual({ jobId: reviewJob, status: "applied", inserted: 1, updated: 0 });
    const live = await cat();
    expect(live.map((i) => [i.sku, i.price_minor, i.revision])).toEqual([["HR-1001", "4500", 1], ["HR-2002", "3500", 1]]);
    const applied = await det(reviewJob);
    expect([applied.status, applied.rows.filter((r) => r.included).map((r) => r.id)]).toEqual(["applied", [ins.id]]);
    expect(await env.rows("SELECT source,source_ref,subject_type::text FROM source_records WHERE tenant_id=$1 AND subject_id=$2",
      [env.a, live[0]!.id])).toEqual([{ source: "document_intake", source_ref: `${reviewJob}:p${ins.pageNo}#r${ins.rowIndex}`,
      subject_type: "catalog_item" }]);
    await env.session(ownerA).observeSource({ subject: { type: "catalog_item", id: live[0]!.id },
      source: "document_intake", sourceRef: "recheck" }, randomUUID());
    expect(await env.count("SELECT count(*) AS n FROM source_records WHERE tenant_id=$1 AND subject_id=$2", [env.a, live[0]!.id])).toBe(1);
    expect(errReason(await rejected(mem(ownerA).discard(reviewJob, randomUUID())))).toBe("intake_not_in_review");
    expect(errReason(await rejected(mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [upd.id] },
      randomUUID())))).toBe("intake_not_in_review");

    const j2 = await intakeOne(pdfVar(50)), d2 = await det(j2), u2 = d2.rows.find((r) => r.diffOp === "update")!;
    expect(d2.counts).toEqual({ insert: 0, update: 1, unchanged: 1, invalid: 1 });
    const p2 = await mem(ownerA).proposeApply(j2, { diffDigest: d2.diffDigest, includedRowIds: [u2.id] }, randomUUID());
    await env.service((tx) => tx.query(
      "UPDATE catalog_items SET price_minor=4000,revision=revision+1,updated_at=$2 WHERE tenant_id=$1 AND sku='HR-2002'",
      [env.a, new Date(env.clk.now)]));
    const err = await rejected(env.session(ownerA).approveApproval(p2.result.id, {}, randomUUID()));
    expect(err).toBeInstanceOf(Conflict); expect(errReason(err)).toBe("intake_target_changed");
    expect((await cat()).find((i) => i.sku === "HR-2002")).toMatchObject({ price_minor: "4000", revision: 2 });
    await mem(ownerA).discard(j2, randomUUID()); expect((await det(j2)).status).toBe("discarded");

    const n0 = store.objects.size; expect(await intake().sweepFiles()).toBe(0); env.clk.add(31 * DAY);
    const rm = await intake().sweepFiles();
    expect([rm > 0, store.objects.size, await intake().sweepFiles()]).toEqual([true, n0 - rm, 0]);
    const leftQ = "SELECT count(*) AS n FROM document_intake_jobs WHERE file_deleted_at IS NULL AND finished_at IS NOT NULL";
    expect(await env.count(leftQ)).toBe(0);
    const ks = randomUUID(), bs = pdfVar(71), fs = await up(bs, ownerA, ks);
    expect((await runW())?.job.id).toBe(fs.jobId); await mem(ownerA).discard(fs.jobId, randomUUID()); env.clk.add(31 * DAY);
    expect(await intake().sweepFiles()).toBe(1);
    expect(store.objects.has(intakeFilePath(env.a, fs.jobId, createHash("sha256").update(bs).digest("hex")))).toBe(false);
    const put = vi.spyOn(store, "put");
    try {
      expect(await up(bs, ownerA, ks)).toEqual(fs);
      expect(await rejected(up(pdfVar(72), ownerA, ks))).toBeInstanceOf(IdempotencyConflict);
      expect(put).not.toHaveBeenCalled();
    } finally { put.mockRestore(); }
    expect(await env.count("SELECT count(*) AS n FROM document_intake_jobs WHERE tenant_id=$1 AND id=$2 AND file_deleted_at IS NOT NULL",
      [env.a, fs.jobId])).toBe(1);

    expect((await mem(ownerB, env.b).list()).items).toHaveLength(0);
    expect(await rejected(mem(ownerB, env.b).get(reviewJob))).toBeInstanceOf(NotFound);
    expect(await env.database.db.tenant(env.b, async (tx) => ({
      jobs: (await tx.query("SELECT 1 FROM document_intake_jobs")).rowCount,
      rows: (await tx.query("SELECT 1 FROM document_intake_rows")).rowCount,
      items: (await tx.query("SELECT 1 FROM catalog_items")).rowCount,
    }))).toEqual({ jobs: 0, rows: 0, items: 0 });
    const bJob = await up(pdfVar(60), ownerB, randomUUID(), { filename: "b.pdf", tenant: env.b }); env.clk.add(1000);
    const aJob = await up(pdfVar(61), ownerA, randomUUID(), { filename: "a.pdf" }), w = intake().worker;
    const cb = (await w.claim())!, ca = (await w.claim())!;
    expect([[cb.id, cb.tenantId], [ca.id, ca.tenantId]]).toEqual([[bJob.jobId, env.b], [aJob.jobId, env.a]]);
    expect((await w.file(ca.id, ca.leaseToken)).byteLength).toBeGreaterThan(0);
    expect(errReason(await rejected(w.file(cb.id, ca.leaseToken)))).toBe("lease_lost");
    expect(errReason(await rejected(w.file(ca.id, cb.leaseToken)))).toBe("lease_lost");
    expect(await rejected(w.result(cb.id, ca.leaseToken, FAKE_PRICE_LIST))).toBeInstanceOf(ActionError);
    expect((await mem(ownerB, env.b).list()).items.map((j) => j.id)).toEqual([bJob.jobId]);
    expect(await rejected(mem(ownerA).get(bJob.jobId))).toBeInstanceOf(NotFound);
  });
});
