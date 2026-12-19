// Document intake over HTTP (DL-3, DL-5, DL-12..DL-14, DL-18) as zs_runtime with fake Docling port.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  INTAKE_MAX_BYTES, approvalOutputSchema, intakeClaimResponseSchema, intakeJobDetailSchema,
  intakeJobListSchema, intakeUploadResultSchema, type ClaimedIntakeJob,
} from "@zs/contracts";
import { FAKE_PRICE_LIST, createFakeDoclingPort, runDocumentIntakeWorker, type IntakeWorkerApi } from "@zs/core";
import { call, INTAKE_WORKER_TOKEN, ORIGIN, signedInMember, type MemberSetup } from "./helpers.js";
import { errOf, useApi } from "./helpers-t09.js";
const api = useApi({ documentIntake: true }); let staff: MemberSetup;
beforeAll(async () => { staff = await signedInMember(api.h.database, api.h.fixture, api.h.a.tenantId, "staff"); });
const pdf = (size = 400): Uint8Array => {
  const b = new Uint8Array(size).fill(32); b.set(new TextEncoder().encode("%PDF-1.4\n"));
  b.set(new TextEncoder().encode(`\n% ${randomUUID()}\n%%EOF`), size - 60); return b;
};
const upload = async (token: string, bytes: Uint8Array, o: { type?: string; key?: string } = {}) => {
  const res = await api.h.app.request("/v1/document-intake/uploads", { method: "POST", body: bytes as Uint8Array<ArrayBuffer>,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": o.type ?? "application/pdf",
      "Idempotency-Key": o.key ?? randomUUID(), "X-Filename": "price-list.pdf" } });
  const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null };
};
const worker = (path: string, o: { token?: string | null; lease?: string; body?: unknown } = {}) =>
  call(api.h.app, "POST", `/v1/workers/document-intake${path}`, {
    ...(o.token === null ? {} : { token: o.token ?? INTAKE_WORKER_TOKEN }),
    ...(o.lease ? { headers: { "X-Lease-Token": o.lease } } : {}), ...(o.body === undefined ? {} : { body: o.body }) });
const httpWorker: IntakeWorkerApi = {
  claim: async (): Promise<ClaimedIntakeJob | null> => intakeClaimResponseSchema.parse((await worker("/claim")).body).job,
  async file(id, lease) {
    const r = await api.h.app.request(`/v1/workers/document-intake/jobs/${id}/file`,
      { headers: { Authorization: `Bearer ${INTAKE_WORKER_TOKEN}`, "X-Lease-Token": lease } });
    if (r.status !== 200) throw new Error(`file ${r.status}`); return new Uint8Array(await r.arrayBuffer());
  },
  async result(id, lease, body) {
    const r = await worker(`/jobs/${id}/result`, { lease, body });
    if (r.status !== 200) throw new Error(`result ${r.status}`);
    return r.body;
  },
  async fail(id, lease, body) {
    const r = await worker(`/jobs/${id}/result`, { lease, body }); if (r.status !== 200) throw new Error(`fail ${r.status}`); return r.body;
  },
};
const detail = async (token: string, id: string) => {
  const r = await call(api.h.app, "GET", `/v1/document-intake/jobs/${id}`, { token });
  expect(r.status, JSON.stringify(r.body)).toBe(200); return intakeJobDetailSchema.parse(r.body);
};
const drainAndQueue = async () => {
  while (await httpWorker.claim()) { /* drain */ }
  const { jobId } = intakeUploadResultSchema.parse((await upload(api.h.a.token, pdf())).body);
  const claimed = (await httpWorker.claim())!; expect(claimed.id).toBe(jobId); return { jobId, claimed };
};
describe("document intake over HTTP", () => {
  it("guards /v1/workers/document-intake/* behind the worker bearer token", async () => {
    for (const token of [null, "wrong-token-wrong-token-wrong-token-1234", api.h.a.token])
      expect((await worker("/claim", { token })).status).toBe(401);
    expect((await worker("/claim")).status).toBe(200);
  });
  it("validates uploads, runs parse/review/approval/tenant-B isolation, DL-5 routes, size limits, CORS, discard", async () => {
    const { app, a, b, fixture, documentIntake } = api.h;
    const ok = await upload(a.token, pdf(200 * 1024));
    expect([ok.status, intakeUploadResultSchema.parse(ok.body).status]).toEqual([201, "queued"]);
    const over = await upload(a.token, pdf(INTAKE_MAX_BYTES + 100));
    expect([over.status, errOf(over).details, documentIntake!.store !== undefined]).toEqual([413, { reason: "file_too_large" }, true]);
    expect([(await upload(staff.token, pdf())).status, (await upload(a.token, pdf(), { type: "text/plain" })).status,
      (await upload(a.token, new TextEncoder().encode("hello, this is not a pdf at all"))).status,
      (await call(app, "POST", "/v1/document-intake/uploads", { token: a.token })).status]).toEqual([403, 400, 400, 400]);
    while (await httpWorker.claim()) { /* drain */ }
    const [key, bytes] = [randomUUID(), pdf()]; const uploaded = await upload(a.token, bytes, { key });
    const { jobId } = intakeUploadResultSchema.parse(uploaded.body);
    expect([uploaded.status, intakeUploadResultSchema.parse((await upload(a.token, bytes, { key })).body).jobId]).toEqual([201, jobId]);
    const claimed = await httpWorker.claim(); expect(claimed?.id).toBe(jobId);
    expect((await runDocumentIntakeWorker({ api: { ...httpWorker, claim: async () => claimed }, port: createFakeDoclingPort() }))?.outcome)
      .toMatchObject({ status: "review" });
    const job = await detail(a.token, jobId); const inserts = job.rows.filter((r) => r.diffOp === "insert");
    expect([job.status, inserts.length, job.rows.find((r) => r.diffOp === "invalid"), job.rows[0]]).toMatchObject([
      "review", 2, { invalidReason: "missing_key", pageNo: 2 }, { pageNo: 1, sourceSnippet: expect.stringContaining("HR-1001") }]);
    const [chosen, body] = [inserts[0]!, { includedRowIds: [inserts[0]!.id], diffDigest: job.diffDigest }];
    const prop = await call(app, "POST", `/v1/document-intake/jobs/${jobId}/apply`, { token: a.token, key: randomUUID(), body });
    const approval = approvalOutputSchema.parse(prop.body).result;
    const skus = () => fixture.service(async (tx) => (await tx.query("SELECT sku FROM catalog_items WHERE tenant_id=$1", [a.tenantId]))
      .rows.map((r: { sku: string }) => r.sku));
    expect([prop.status, await skus(), (await detail(a.token, jobId)).status]).toEqual([201, [], "review"]);
    const stale = await call(app, "POST", `/v1/document-intake/jobs/${jobId}/apply`,
      { token: a.token, key: randomUUID(), body: { ...body, diffDigest: "0".repeat(64) } });
    expect([stale.status, errOf(stale).details]).toEqual([409, { reason: "intake_changed" }]);
    expect((await call(app, "POST", `/v1/approvals/${approval.id}/approve`,
      { token: a.token, key: randomUUID(), body: {} })).status).toBe(200);
    expect([await skus(), (await detail(a.token, jobId)).status,
      (await call(app, "GET", `/v1/document-intake/jobs/${jobId}`, { token: b.token })).status,
      intakeJobListSchema.parse((await call(app, "GET", "/v1/document-intake/jobs", { token: b.token })).body)
        .items.map((i) => i.id).includes(jobId),
      (await call(app, "GET", "/v1/document-intake/jobs", { token: staff.token })).status])
      .toEqual([[chosen.proposed!.sku], "applied", 404, false, 403]);
    const f = await drainAndQueue();
    expect([(await worker(`/jobs/${f.jobId}/fail`, { lease: f.claimed.leaseToken, body: { reason: "timeout" } })).status,
      (await detail(a.token, f.jobId)).status]).toEqual([401, "claimed"]);
    const failed = await worker(`/jobs/${f.jobId}/result`, { lease: f.claimed.leaseToken, body: { reason: "timeout" } });
    expect([failed.status, failed.body, await detail(a.token, f.jobId),
      (await worker(`/jobs/${f.jobId}/result`, { lease: f.claimed.leaseToken, body: { reason: "timeout" } })).body]).toMatchObject([
      200, { status: "failed", failureReason: "timeout" }, { status: "failed", failureReason: "timeout" }, { status: "failed" }]);
    for (const n of [2000, 5000])
      expect((await call(app, "POST", `/v1/document-intake/jobs/${randomUUID()}/apply`, { token: a.token, key: randomUUID(),
        body: { includedRowIds: Array.from({ length: n }, () => randomUUID()), diffDigest: "0".repeat(64) } })).status).toBe(404);
    expect([(await call(app, "POST", `/v1/document-intake/jobs/${randomUUID()}/discard`,
      { token: a.token, key: randomUUID(), body: { padding: "x".repeat(70 * 1024) } })).status,
    (await worker(`/jobs/${randomUUID()}/result`, { lease: randomUUID(), body: { padding: "x".repeat(9 * 1024 * 1024) } })).status])
      .toEqual([413, 409]);
    const cors = await app.request("/v1/document-intake/uploads", { method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,idempotency-key,x-filename" } });
    expect(cors.headers.get("Access-Control-Allow-Headers")?.toLowerCase()).toContain("x-filename");
    const d = await drainAndQueue();
    await runDocumentIntakeWorker({ api: { ...httpWorker, claim: async () => d.claimed },
      port: createFakeDoclingPort({ result: FAKE_PRICE_LIST }) });
    expect([(await call(app, "POST", `/v1/document-intake/jobs/${d.jobId}/discard`, { token: a.token, key: randomUUID() })).status,
      (await detail(a.token, d.jobId)).status,
      (await call(app, "POST", `/v1/document-intake/jobs/${d.jobId}/discard`, { token: b.token, key: randomUUID() })).status])
      .toEqual([200, "discarded", 404]);
  });
});
