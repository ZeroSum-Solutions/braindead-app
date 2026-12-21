import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ActionError, CATALOG_INTAKE_APPLY_ACTION, CATALOG_INTAKE_UPLOAD_ACTION, DOCUMENT_INTAKE_JOB_TARGET,
  INTAKE_LEASE_MS, INTAKE_MAX_BYTES, IdempotencyConflict, NotFound, Refused, TenantDenied, idempotencyKeySchema,
} from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import {
  FAKE_PRICE_LIST, InMemoryIntakeFileStore, createDocumentIntakeSession, createFakeDoclingPort,
  intakeFilePath, intakeJobId, memberDispatch, runDocumentIntakeWorker,
} from "../src/index.js";
import { DAY, expectAll, expectErr, expectReason, match, mkCmd, openTwoTenant, rejected, uid } from "./edge-helpers.js";

const START = Date.parse("2026-10-24T09:00:00.000Z");
const PDF = readFileSync(new URL("./fixtures/document-intake/price-list.pdf", import.meta.url));
const pdfVar = (n: number) => Buffer.concat([PDF, Buffer.from(`\n% variant ${n}\n`)]);
const store = new InMemoryIntakeFileStore(), port = createFakeDoclingPort();

let env: Awaited<ReturnType<typeof openTwoTenant>>, ownerA: string, staffA: string, ownerB: string, reviewJob: string;
const intake = () => createDocumentIntakeSession(env.deps(), { store });
const mem = (a: string, t = env.a) => intake().forMember({ tenantId: t, actorId: a });
const up = (bytes: Uint8Array, actor = ownerA, key = uid(), x: { filename?: string; contentType?: string; tenant?: string } = {}) =>
  mem(actor, x.tenant ?? env.a).upload(
    { bytes, filename: x.filename ?? "spring-prices.pdf", contentType: x.contentType ?? "application/pdf" }, key);
const det = (id: string, actor = ownerA, t = env.a) => mem(actor, t).get(id);
const runW = (timeoutMs?: number) => runDocumentIntakeWorker({ api: intake().worker, port, ...(timeoutMs ? { timeoutMs } : {}) });
const cat = (t = env.a) => env.rows<{ id: string; sku: string; price_minor: string; revision: number }>(
  "SELECT id,sku,price_minor::text,revision FROM catalog_items WHERE tenant_id=$1 ORDER BY sku", [t]);
const intakeOne = async (b: Buffer) => { const q = await up(b); expect((await runW())?.job.id).toBe(q.jobId); return q.jobId; };
const shaPath = (k: string, b: Buffer) => intakeFilePath(env.a, intakeJobId(env.a, k), createHash("sha256").update(b).digest("hex"));

beforeAll(async () => {
  env = await openTwoTenant(START);
  const m = await env.members(); ownerA = m.owner.userId; staffA = m.staff.userId; ownerB = m.ownerB.userId;
  await env.service((tx) => tx.query(
    "INSERT INTO catalog_items (tenant_id,id,sku,title,description,price_minor,currency,attributes,active,revision,created_at,updated_at)"
    + " VALUES ($1,$2,'HR-2002','Wool scarf','Hand finished',3500,'USD','{\"Color\":\"Grey\"}'::jsonb,true,1,$3,$3)",
    [env.a, uid(), new Date(START)]));
});
afterAll(() => env?.close());

describe("document intake (DL-3..DL-16)", () => {
  it("checks fixture, rejects bad uploads, replays, rejects reused keys and keeps losing race PDF (ZSB-13)", async () => {
    expect([PDF.subarray(0, 5).toString("latin1"), PDF.byteLength < 4096, idempotencyKeySchema.safeParse("document-intake:abc:1").success])
      .toEqual(["%PDF-", true, false]);
    expect(await port.extract({ tenantId: env.a, jobId: uid(), fileSha256: "0".repeat(64), bytes: PDF, maxPages: 50 }))
      .toEqual(FAKE_PRICE_LIST);
    port.calls.length = 0;
    const n0 = store.objects.size, docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    await expect(up(PDF, staffA)).rejects.toBeInstanceOf(TenantDenied);
    await expectAll([() => up(PDF, ownerA, uid(), { filename: "a.docx", contentType: docx }),
      () => up(Buffer.from("MZ not a pdf at all"))], "ValidationFailed");
    await expect(up(new Uint8Array(INTAKE_MAX_BYTES + 1))).rejects.toBeInstanceOf(Refused);
    expect([store.objects.size, await env.cnt("document_intake_jobs", "tenant_id=$1", [env.a])]).toEqual([n0, 0]);
    const k1 = uid(), b1 = pdfVar(0);
    const f1 = await up(b1, ownerA, k1, { filename: "retry.pdf", contentType: "application/pdf; charset=binary" });
    expect([await up(b1, ownerA, k1, { filename: "retry.pdf" }),
      store.objects.has(intakeFilePath(env.a, f1.jobId, createHash("sha256").update(b1).digest("hex"))),
      await env.cnt("document_intake_jobs", "tenant_id=$1 AND id=$2", [env.a, f1.jobId]),
      (await runW())?.outcome?.status]).toEqual([f1, true, 1, "review"]);
    await mem(ownerA).discard(f1.jobId, uid());
    const k2 = uid();
    await env.session(ownerA).upsertContact({ displayName: "Key holder", email: "key-holder@example.com" }, k2);
    const put = vi.spyOn(store, "put");
    try { await expect(up(pdfVar(80), ownerA, k2)).rejects.toBeInstanceOf(IdempotencyConflict); expect(put).not.toHaveBeenCalled(); }
    finally { put.mockRestore(); }
    let calls = 0;
    const tenant: ScopedDatabase["tenant"] = (id, work, opts) =>
      ++calls === 3 ? Promise.reject(new Error("dispatch broke")) : env.database.db.tenant(id, work, opts);
    const broken = createDocumentIntakeSession({ ...env.deps(), db: Object.assign(Object.create(env.database.db), { tenant }) }, { store })
      .forMember({ tenantId: env.a, actorId: ownerA });
    const k3 = uid(), b3 = pdfVar(83), payload = { bytes: b3, filename: "race.pdf", contentType: "application/pdf" };
    let loser: unknown; const winStore = new InMemoryIntakeFileStore();
    winStore.put = async (at, data) => { await store.put(at, data); loser = await rejected(broken.upload(payload, k3)); };
    const queued = await createDocumentIntakeSession(env.deps(), { store: winStore })
      .forMember({ tenantId: env.a, actorId: ownerA }).upload(payload, k3);
    expect(loser).toMatchObject({ message: "dispatch broke" });
    expect([store.deleted.includes(shaPath(k3, b3)), store.objects.get(shaPath(k3, b3))]).toEqual([false, new Uint8Array(b3)]);
    const run = await runW(); expect([run?.job.id, run?.outcome?.status]).toEqual([queued.jobId, "review"]);
    await mem(ownerA).discard(queued.jobId, uid());
  });

  it("builds diff with provenance, replays result, enforces limits and handles leases", async () => {
    reviewJob = await intakeOne(pdfVar(1));
    const job = await det(reviewJob), byOp = Object.fromEntries(job.rows.map((r) => [r.diffOp, r]));
    expect(job).toMatchObject({
      status: "review", pageCount: 2, parserVersion: "fake-docling-1", counts: { insert: 1, update: 1, unchanged: 0, invalid: 1 },
    });
    expect(byOp.insert!.proposed).toMatchObject({ sku: "HR-1001", title: "Linen shirt", priceMinor: 4500, attributes: { Color: "Sand" } });
    expect([byOp.update!.changedFields.includes("priceMinor"), byOp.update!.current!.priceMinor, byOp.update!.proposed!.priceMinor,
      job.rows.every((r) => r.pageNo >= 1 && r.pageNo <= 2 && r.bbox.length === 4 && r.sourceSnippet.length > 0),
      (await cat()).map((i) => [i.sku, i.price_minor, i.revision])])
      .toEqual([true, 3500, 3850, true, [["HR-2002", "3500", 1]]]);
    expect(byOp.invalid!).toMatchObject({ invalidReason: "missing_key", included: false, pageNo: 2 });
    const cl = await env.one<{ lease_token: string }>("SELECT lease_token FROM document_intake_jobs WHERE id=$1", [reviewJob]);
    await match(intake().worker.result(reviewJob, cl.lease_token, FAKE_PRICE_LIST),
      { status: "review", counts: { insert: 1, update: 1, unchanged: 0, invalid: 1 } });
    expect(await env.cnt("document_intake_rows", "tenant_id=$1 AND job_id=$2", [env.a, reviewJob])).toBe(3);
    await expectReason(intake().worker.file(reviewJob, cl.lease_token), "lease_lost");
    const w = intake().worker, a = await up(pdfVar(32)), ca = (await w.claim())!;
    await match(w.result(ca.id, ca.leaseToken, { ...FAKE_PRICE_LIST, pageCount: 51 }),
      { status: "failed", failureReason: "too_many_pages" });
    const b = await up(pdfVar(33)), cb = (await w.claim())!;
    const dirty = { ...FAKE_PRICE_LIST, tables: [{ headers: ["Item No"],
      rows: [{ cells: ["HR-9\u0000"], pageNo: 1, bbox: [0.1, 0.1, 0.9, 0.2], snippet: "x" }] }] };
    await expectErr(w.result(cb.id, cb.leaseToken, dirty), "ValidationFailed");
    await match(det(b.jobId), { status: "failed", failureReason: "invalid_result", rows: [] });
    expect(await env.cnt("document_intake_rows", "tenant_id=$1 AND job_id=ANY($2::uuid[])", [env.a, [a.jobId, b.jobId]])).toBe(0);
    const q1 = await up(pdfVar(40)), c1 = (await w.claim())!;
    expect([c1.id, c1.attempt, await w.claim()]).toEqual([q1.jobId, 1, null]);
    env.clk.add(INTAKE_LEASE_MS + 1000); const c2 = (await w.claim())!;
    expect([c2.id, c2.attempt, c2.leaseToken !== c1.leaseToken]).toEqual([q1.jobId, 2, true]);
    await expectReason(w.result(c1.id, c1.leaseToken, FAKE_PRICE_LIST), "lease_lost");
    env.clk.add(INTAKE_LEASE_MS + 1000); expect((await w.claim())!.attempt).toBe(3);
    env.clk.add(INTAKE_LEASE_MS + 1000); expect(await w.claim()).toBeNull();
    await match(det(q1.jobId), { status: "failed", failureReason: "worker_error" });
    const q2 = await up(pdfVar(70)), held = (await w.claim())!;
    expect((await w.file(held.id, held.leaseToken)).byteLength).toBeGreaterThan(0);
    env.clk.add(INTAKE_LEASE_MS + 1000);
    for (const fn of [() => w.file(held.id, held.leaseToken), () => w.result(held.id, held.leaseToken, FAKE_PRICE_LIST),
      () => w.fail(held.id, held.leaseToken, { reason: "worker_error" })]) await expectReason(fn(), "lease_lost");
    expect((await det(q2.jobId)).status).toBe("claimed");
    const ag = (await w.claim())!; expect([ag.id, ag.attempt]).toEqual([q2.jobId, 2]);
    const res = await w.result(ag.id, ag.leaseToken, FAKE_PRICE_LIST); expect(res.status).toBe("review");
    env.clk.add(INTAKE_LEASE_MS + 1000); expect(await w.result(ag.id, ag.leaseToken, FAKE_PRICE_LIST)).toEqual(res);
    await mem(ownerA).discard(q2.jobId, uid());
  });

  it.each([
    ["too_many_pages", "too_many_pages", 10, undefined], ["timeout", "timeout", 20, undefined],
    ["crash", "worker_error", 30, undefined], ["hang", "timeout", 40, 25],
  ] as const)("mode %s fails job %s with no rows", async (mode, exp, n, tmo) => {
    port.mode = mode;
    try {
      const q = await up(pdfVar(n)), run = await runW(tmo), job = await det(q.jobId);
      expect(run?.outcome).toMatchObject({ jobId: q.jobId, status: "failed", failureReason: exp });
      expect(job).toMatchObject({ status: "failed", failureReason: exp, rows: [] });
      expect(job.finishedAt).not.toBeNull();
    } finally { port.mode = "ok"; }
  });

  it("gates apply behind owner approval, handles target drift, sweeps after 30d and isolates tenants", async () => {
    const fakeId = uid();
    expect(await rejected(env.session(ownerA).requestApproval({
      action: { actionType: CATALOG_INTAKE_UPLOAD_ACTION, target: { type: DOCUMENT_INTAKE_JOB_TARGET, id: fakeId },
        payload: { jobId: fakeId, targetKind: "catalog", source: "upload",
          filename: "x.pdf", fileSha256: "a".repeat(64), byteLength: 100 } },
      summary: "Upload without bytes", expiresInMinutes: 60,
    }, uid()))).toBeDefined();
    expect(await env.cnt("approvals", "tenant_id=$1 AND action_type=$2", [env.a, CATALOG_INTAKE_UPLOAD_ACTION])).toBe(0);
    const job = await det(reviewJob), ins = job.rows.find((r) => r.diffOp === "insert")!;
    const upd = job.rows.find((r) => r.diffOp === "update")!, inv = job.rows.find((r) => r.diffOp === "invalid")!;
    const applyCmd = mkCmd(env.a, CATALOG_INTAKE_APPLY_ACTION, DOCUMENT_INTAKE_JOB_TARGET, reviewJob,
      { jobId: reviewJob, includedRowIds: [ins.id], diffDigest: job.diffDigest! });
    await expectAll([() => memberDispatch(env.deps(), { tenantId: env.a, actorId: ownerA })(applyCmd as never),
      () => mem(staffA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [ins.id] }, uid())], TenantDenied);
    await expectAll([[inv.id], [uid()], []].map((ids) =>
      () => mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: ids }, uid())), "ValidationFailed");
    await expectReason(mem(ownerA).proposeApply(reviewJob, { diffDigest: "f".repeat(64), includedRowIds: [ins.id] }, uid()),
      "intake_changed");
    expect(await cat()).toHaveLength(1);
    const prop = await mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [ins.id] }, uid());
    expect([prop.result.actionType, prop.result.summary.includes("Add 1 and change 0")]).toEqual([CATALOG_INTAKE_APPLY_ACTION, true]);
    expect((await env.session(ownerA).approveApproval(prop.result.id, {}, uid())).execution.result)
      .toEqual({ jobId: reviewJob, status: "applied", inserted: 1, updated: 0 });
    const live = await cat(), applied = await det(reviewJob);
    expect([live.map((i) => [i.sku, i.price_minor, i.revision]), applied.status, applied.rows.filter((r) => r.included).map((r) => r.id)])
      .toEqual([[["HR-1001", "4500", 1], ["HR-2002", "3500", 1]], "applied", [ins.id]]);
    expect(await env.rows("SELECT source,source_ref,subject_type::text FROM source_records WHERE tenant_id=$1 AND subject_id=$2",
      [env.a, live[0]!.id])).toEqual([{ source: "document_intake", source_ref: `${reviewJob}:p${ins.pageNo}#r${ins.rowIndex}`,
      subject_type: "catalog_item" }]);
    await env.session(ownerA).observeSource({ subject: { type: "catalog_item", id: live[0]!.id },
      source: "document_intake", sourceRef: "recheck" }, uid());
    expect(await env.cnt("source_records", "tenant_id=$1 AND subject_id=$2", [env.a, live[0]!.id])).toBe(1);
    await expectReason(mem(ownerA).discard(reviewJob, uid()), "intake_not_in_review");
    await expectReason(mem(ownerA).proposeApply(reviewJob, { diffDigest: job.diffDigest, includedRowIds: [upd.id] }, uid()),
      "intake_not_in_review");
    const j2 = await intakeOne(pdfVar(50)), d2 = await det(j2), u2 = d2.rows.find((r) => r.diffOp === "update")!;
    expect(d2.counts).toEqual({ insert: 0, update: 1, unchanged: 1, invalid: 1 });
    const p2 = await mem(ownerA).proposeApply(j2, { diffDigest: d2.diffDigest, includedRowIds: [u2.id] }, uid());
    await env.service((tx) => tx.query(
      "UPDATE catalog_items SET price_minor=4000,revision=revision+1,updated_at=$2 WHERE tenant_id=$1 AND sku='HR-2002'",
      [env.a, new Date(env.clk.now)]));
    await expectErr(env.session(ownerA).approveApproval(p2.result.id, {}, uid()), "Conflict", "intake_target_changed");
    expect((await cat()).find((i) => i.sku === "HR-2002")).toMatchObject({ price_minor: "4000", revision: 2 });
    await mem(ownerA).discard(j2, uid()); expect((await det(j2)).status).toBe("discarded");
    const n0 = store.objects.size; expect(await intake().sweepFiles()).toBe(0); env.clk.add(31 * DAY);
    const rm = await intake().sweepFiles();
    expect([rm > 0, store.objects.size, await intake().sweepFiles(),
      await env.cnt("document_intake_jobs", "file_deleted_at IS NULL AND finished_at IS NOT NULL")]).toEqual([true, n0 - rm, 0, 0]);
    const ks = uid(), bs = pdfVar(71), fs = await up(bs, ownerA, ks);
    expect((await runW())?.job.id).toBe(fs.jobId); await mem(ownerA).discard(fs.jobId, uid()); env.clk.add(31 * DAY);
    expect([await intake().sweepFiles(),
      store.objects.has(intakeFilePath(env.a, fs.jobId, createHash("sha256").update(bs).digest("hex")))]).toEqual([1, false]);
    const put = vi.spyOn(store, "put");
    try {
      expect(await up(bs, ownerA, ks)).toEqual(fs);
      await expect(up(pdfVar(72), ownerA, ks)).rejects.toBeInstanceOf(IdempotencyConflict);
      expect(put).not.toHaveBeenCalled();
    } finally { put.mockRestore(); }
    expect(await env.cnt("document_intake_jobs", "tenant_id=$1 AND id=$2 AND file_deleted_at IS NOT NULL", [env.a, fs.jobId])).toBe(1);
    expect((await mem(ownerB, env.b).list()).items).toHaveLength(0);
    await expect(mem(ownerB, env.b).get(reviewJob)).rejects.toBeInstanceOf(NotFound);
    expect(await env.database.db.tenant(env.b, async (tx) => ({
      jobs: (await tx.query("SELECT 1 FROM document_intake_jobs")).rowCount,
      rows: (await tx.query("SELECT 1 FROM document_intake_rows")).rowCount,
      items: (await tx.query("SELECT 1 FROM catalog_items")).rowCount,
    }))).toEqual({ jobs: 0, rows: 0, items: 0 });
    const bJob = await up(pdfVar(60), ownerB, uid(), { filename: "b.pdf", tenant: env.b }); env.clk.add(1000);
    const aJob = await up(pdfVar(61), ownerA, uid(), { filename: "a.pdf" }), w = intake().worker;
    const cb = (await w.claim())!, ca = (await w.claim())!;
    expect([[cb.id, cb.tenantId], [ca.id, ca.tenantId], (await w.file(ca.id, ca.leaseToken)).byteLength > 0])
      .toEqual([[bJob.jobId, env.b], [aJob.jobId, env.a], true]);
    await expectReason(w.file(cb.id, ca.leaseToken), "lease_lost");
    await expectReason(w.file(ca.id, cb.leaseToken), "lease_lost");
    await expect(w.result(cb.id, ca.leaseToken, FAKE_PRICE_LIST)).rejects.toBeInstanceOf(ActionError);
    expect((await mem(ownerB, env.b).list()).items.map((j) => j.id)).toEqual([bJob.jobId]);
    await expect(mem(ownerA).get(bJob.jobId)).rejects.toBeInstanceOf(NotFound);
  });
});
