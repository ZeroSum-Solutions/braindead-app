// transcription.md acceptance test over HTTP as zs_runtime on a real DB.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimResponseSchema, MAX_AUDIO_BYTES, transcriptionDetailSchema, transcriptionListSchema,
  uploadTicketSchema, type ClaimedJob,
} from "@zs/contracts";
import {
  createTranscriptionSession, FAKE_TRANSCRIPT, FakeTranscriptionWorker, type AudioObject, type TranscriptionWorkerApi,
} from "@zs/core";
import { call, createApiHarness, NOW, WORKER_TOKEN, type ApiHarness, type TenantSetup } from "./helpers.js";
import { expectErr, rows } from "./setup/t11-helpers.js";

let nowMs = new Date(NOW).getTime();
const clock = { now: () => new Date(nowMs) };
const advance = (ms: number) => { nowMs += ms; };
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness({ transcription: true, clock }); });
afterAll(async () => { await h?.close(); });

const AUDIO = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
const asOwner = (t: TenantSetup, method: string, path: string, body?: unknown, key: string | null = randomUUID()) =>
  call(h.app, method, `/v1/transcriptions${path}`, {
    token: t.token, ...(body === undefined ? {} : { body }), ...(key === null ? {} : { key }),
  });
const detail = async (t: TenantSetup, id: string) =>
  transcriptionDetailSchema.parse((await asOwner(t, "GET", `/${id}`, undefined, null)).body);
async function upload(t: TenantSetup, bytes = AUDIO) {
  const res = await asOwner(t, "POST", "/uploads", {});
  expect(res.status).toBe(201);
  const ticket = uploadTicketSchema.parse(res.body);
  expect(ticket.path).toBe(`audio/${t.tenantId}/${ticket.jobId}`);
  h.transcription!.audio.put(ticket.path, bytes);
  const enqueued = await asOwner(t, "POST", "", {
    sourceKind: "media_upload", jobId: ticket.jobId, declaredBytes: bytes.byteLength, rightsConfirmed: true, containsHealthData: false,
  });
  return { ticket, enqueued };
}
const worker = (path: string, opts: { method?: string; token?: string | null; lease?: string; body?: unknown } = {}) =>
  call(h.app, opts.method ?? "POST", `/worker/v1/transcription${path}`, {
    ...(opts.token === null ? {} : { token: opts.token ?? WORKER_TOKEN }),
    ...(opts.lease ? { headers: { "X-Lease-Token": opts.lease } } : {}),
    ...(opts.body === undefined ? {} : { body: opts.body }),
  });
const claim = async (): Promise<ClaimedJob | null> => claimResponseSchema.parse((await worker("/claim")).body).job;
const countRows = async (table: "transcripts" | "transcription_jobs", tid: string, col: "job_id" | "id", jobId: string) =>
  Number((await rows<{ n: string }>(h, `SELECT count(*) AS n FROM ${table} WHERE tenant_id=$1 AND ${col}=$2`, [tid, jobId]))[0]!.n);

const httpWorker: TranscriptionWorkerApi = {
  claim,
  async audio(jobId, leaseToken): Promise<AudioObject> {
    const res = await h.app.request(`/worker/v1/transcription/jobs/${jobId}/audio`,
      { headers: { Authorization: `Bearer ${WORKER_TOKEN}`, "X-Lease-Token": leaseToken } });
    if (res.status !== 200) throw new Error(`audio ${res.status}`);
    const body = new Uint8Array(await res.arrayBuffer());
    return { body, bytes: body.byteLength, contentType: res.headers.get("Content-Type") ?? "" };
  },
  async complete(jobId, leaseToken, transcript) {
    const res = await worker(`/jobs/${jobId}/complete`, { lease: leaseToken, body: transcript });
    if (res.status !== 200) throw new Error(`complete ${res.status}`);
    return res.body;
  },
  async fail(jobId, leaseToken, body) {
    const res = await worker(`/jobs/${jobId}/fail`, { lease: leaseToken, body });
    if (res.status !== 200) throw new Error(`fail ${res.status}`);
    return res.body;
  },
};

describe("transcription (X-1..X-4, X-7..X-9)", () => {
  it("refuses recorded_call, unknown source, health data, missing rights, oversize, missing/lied upload, voicemail, no key", async () => {
    const jobId = randomUUID();
    const base = { sourceKind: "media_upload", jobId, declaredBytes: AUDIO.byteLength, containsHealthData: false };
    for (const [body, key, status, code, reason] of [
      [{ sourceKind: "recorded_call", jobId: randomUUID() }, randomUUID(), 409, "Conflict", "consent_required"],
      [{ sourceKind: "bogus", jobId: randomUUID() }, randomUUID(), 404],
      [{ ...base }, randomUUID(), 400, "ValidationFailed"],
      [{ ...base, rightsConfirmed: true, declaredBytes: MAX_AUDIO_BYTES + 1 }, randomUUID(), 413, undefined, "audio_too_large"],
      [{ ...base, rightsConfirmed: true }, randomUUID(), 404],
      [{ sourceKind: "voicemail", voicemailId: randomUUID() }, randomUUID(), 403],
      [{ sourceKind: "media_upload" }, null, 400],
    ] as [unknown, string | null, number, string?, string?][]) {
      const res = await asOwner(h.a, "POST", "", body, key);
      if (code || reason) expectErr(res, status, code, reason);
      else expect(res.status).toBe(status);
      if (status === 400 && key) expect(JSON.stringify(res.body)).toContain("rightsConfirmed");
    }
    h.transcription!.audio.put(`audio/${h.a.tenantId}/${jobId}`, AUDIO);
    const noHealth = { sourceKind: "media_upload", jobId, declaredBytes: AUDIO.byteLength, rightsConfirmed: true };
    for (const flag of [{}, { containsHealthData: true }, { containsHealthData: "no" }])
      expectErr(await asOwner(h.a, "POST", "", { ...noHealth, ...flag }), 422, "ValidationFailed", "health_data_forbidden");
    expect((await asOwner(h.a, "POST", "", { ...base, rightsConfirmed: true, declaredBytes: 2 })).status).toBe(413);
    expect((await asOwner(h.a, "GET", "", undefined, null)).body).toEqual({ items: [] });
  });

  it("completes upload with 2 speakers, deletes audio, replays enqueue key, rejects conflict", async () => {
    const { ticket, enqueued } = await upload(h.a);
    expect([enqueued.status, enqueued.body.result]).toEqual([201, { jobId: ticket.jobId, status: "queued" }]);
    expect(await detail(h.a, ticket.jobId)).toMatchObject({ id: ticket.jobId, status: "queued", attempts: 0, transcript: null });
    const run = await new FakeTranscriptionWorker(httpWorker).runOnce();
    expect([run?.job, run?.audioBytes]).toEqual([
      expect.objectContaining({ id: ticket.jobId, tenantId: h.a.tenantId, attempt: 1, sourceKind: "media_upload" }), AUDIO.byteLength,
    ]);
    expect(await detail(h.a, ticket.jobId)).toMatchObject({
      status: "completed", attempts: 1, completedAt: NOW,
      transcript: {
        language: "en", durationMs: 9000, speakers: ["S1", "S2"], modelIds: FAKE_TRANSCRIPT.modelIds,
        expiresAt: new Date(nowMs + 90 * 24 * 3600 * 1000).toISOString(), segments: FAKE_TRANSCRIPT.segments,
      },
    });
    expect(transcriptionListSchema.parse((await asOwner(h.a, "GET", "", undefined, null)).body).items[0])
      .toMatchObject({ id: ticket.jobId, status: "completed", transcript: { speakerCount: 2, segmentCount: 3 } });
    expect([h.transcription!.audio.objects.has(ticket.path), await claim()]).toEqual([false, null]);

    const jobId = randomUUID();
    h.transcription!.audio.put(`audio/${h.a.tenantId}/${jobId}`, AUDIO);
    const [key, body] = [randomUUID(), {
      sourceKind: "media_upload", jobId, declaredBytes: AUDIO.byteLength, rightsConfirmed: true, containsHealthData: false,
    }];
    const first = await asOwner(h.a, "POST", "", body, key);
    expect([first.status, (await asOwner(h.a, "POST", "", body, key)).body, (await asOwner(h.a, "POST", "", body)).status])
      .toEqual([201, first.body, 409]);
    expect(await countRows("transcription_jobs", h.a.tenantId, "id", jobId)).toBe(1);
    const job = (await claim())!;
    await worker(`/jobs/${job.id}/fail`, { lease: job.leaseToken, body: { errorCode: "audio_format" } });
  });

  it("enforces lease tokens, replays completion once, validates schema, and dead-letters retries/leases", async () => {
    const { ticket } = await upload(h.a);
    const first = (await claim())!;
    advance(10 * 60_000 + 1_000);
    const second = (await claim())!;
    expect([second.id, second.attempt, second.leaseToken === first.leaseToken]).toEqual([ticket.jobId, 2, false]);
    expectErr(await worker(`/jobs/${first.id}/complete`, { lease: first.leaseToken, body: FAKE_TRANSCRIPT }),
      409, "Conflict", "lease_lost");
    expect([(await worker(`/jobs/${first.id}/heartbeat`, { lease: first.leaseToken })).status,
      (await worker(`/jobs/${first.id}/audio`, { method: "GET", lease: first.leaseToken })).status,
      await countRows("transcripts", h.a.tenantId, "job_id", first.id)]).toEqual([409, 404, 0]);
    expect((await worker(`/jobs/${second.id}/heartbeat`, { lease: second.leaseToken })).body.leaseExpiresAt)
      .toBe(new Date(nowMs + 10 * 60_000).toISOString());
    for (const bad of [
      { ...FAKE_TRANSCRIPT, segments: [...FAKE_TRANSCRIPT.segments].reverse() },
      { ...FAKE_TRANSCRIPT, segments: [{ startMs: 0, endMs: 1, speaker: "S10", text: "x" }] },
      { ...FAKE_TRANSCRIPT, segments: [{ startMs: 0, endMs: 1, speaker: null, text: "x".repeat(2001) }] },
      { ...FAKE_TRANSCRIPT, durationMs: 3_600_001 }, { ...FAKE_TRANSCRIPT, extra: true },
    ]) expect((await worker(`/jobs/${second.id}/complete`, { lease: second.leaseToken, body: bad })).status).toBe(400);
    const done = await worker(`/jobs/${second.id}/complete`, { lease: second.leaseToken, body: FAKE_TRANSCRIPT });
    expect([done.status, (await worker(`/jobs/${second.id}/complete`, { lease: second.leaseToken, body: FAKE_TRANSCRIPT })).body,
      await countRows("transcripts", h.a.tenantId, "job_id", second.id)]).toEqual([200, done.body, 1]);
    expect([(await worker(`/jobs/${second.id}/heartbeat`, { lease: second.leaseToken })).status,
      (await worker(`/jobs/${second.id}/audio`, { method: "GET", lease: second.leaseToken })).status]).toEqual([409, 404]);

    const t1 = (await upload(h.a)).ticket;
    const failing = new FakeTranscriptionWorker(httpWorker);
    failing.failWith = "model_crash";
    expect((await failing.runOnce())?.job).toMatchObject({ id: t1.jobId, attempt: 1 });
    expect(await detail(h.a, t1.jobId)).toMatchObject({ status: "failed", attempts: 1, lastErrorCode: "model_crash" });
    expect(await claim()).toBeNull();
    advance(30_000);
    expect((await failing.runOnce())?.job).toMatchObject({ id: t1.jobId, attempt: 2 });
    advance(59_000);
    expect(await claim()).toBeNull();
    advance(1_000);
    expect((await failing.runOnce())?.job).toMatchObject({ id: t1.jobId, attempt: 3 });
    expect(await detail(h.a, t1.jobId))
      .toMatchObject({ status: "dead_letter", attempts: 3, lastErrorCode: "model_crash", transcript: null });
    advance(60_000);
    expect([await claim(), h.transcription!.audio.objects.has(t1.path)]).toEqual([null, false]);

    const t2 = (await upload(h.a)).ticket;
    failing.failWith = "audio_too_long";
    await failing.runOnce();
    expect(await detail(h.a, t2.jobId)).toMatchObject({ status: "dead_letter", attempts: 1, lastErrorCode: "audio_too_long" });
    const t3 = (await upload(h.a)).ticket;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(await claim()).toMatchObject({ id: t3.jobId, attempt });
      advance(10 * 60_000 + 1_000);
    }
    expect([await claim(), h.transcription!.audio.objects.has(t3.path)]).toEqual([null, false]);
    expect(await detail(h.a, t3.jobId)).toMatchObject({ status: "dead_letter", attempts: 3, lastErrorCode: "lease_expired" });
  });

  it("enforces worker/member auth separation, tenant job/lease isolation, and voicemail consent/idempotency", async () => {
    const id = randomUUID();
    for (const [m, p] of [["POST", "/claim"], ["GET", `/jobs/${id}/audio`], ["POST", `/jobs/${id}/heartbeat`],
      ["POST", `/jobs/${id}/complete`], ["POST", `/jobs/${id}/fail`]] as const)
      for (const tok of ["wrong-token-" + "x".repeat(32), "", null])
        expectErr(await worker(p, { method: m, token: tok, body: m === "POST" ? {} : undefined }), 401, "Unauthorized");
    expect([(await worker("/claim", { token: h.a.token })).status,
      (await call(h.app, "GET", "/v1/transcriptions", { token: WORKER_TOKEN })).status]).toEqual([401, 401]);

    const [a, b] = [await upload(h.a), await upload(h.b)];
    expect((await asOwner(h.b, "GET", `/${a.ticket.jobId}`, undefined, null)).status).toBe(404);
    expect(transcriptionListSchema.parse((await asOwner(h.b, "GET", "", undefined, null)).body).items.map((i) => i.id))
      .toEqual([b.ticket.jobId]);
    const jobs = [(await claim())!, (await claim())!];
    const [lA, lB] = [jobs.find((j) => j.tenantId === h.a.tenantId)!, jobs.find((j) => j.tenantId === h.b.tenantId)!];
    expect([(await worker(`/jobs/${lB.id}/audio`, { method: "GET", lease: lA.leaseToken })).status,
      (await worker(`/jobs/${lB.id}/complete`, { lease: lA.leaseToken, body: FAKE_TRANSCRIPT })).status,
      (await worker(`/jobs/${lB.id}/heartbeat`, { lease: lA.leaseToken })).status,
      (await httpWorker.audio(lA.id, lA.leaseToken)).bytes]).toEqual([404, 409, 409, AUDIO.byteLength]);
    await httpWorker.complete(lA.id, lA.leaseToken, FAKE_TRANSCRIPT);
    await httpWorker.complete(lB.id, lB.leaseToken, FAKE_TRANSCRIPT);
    expect([(await asOwner(h.b, "GET", `/${lA.id}`, undefined, null)).status, (await detail(h.b, lB.id)).status])
      .toEqual([404, "completed"]);

    const session = createTranscriptionSession({ db: h.database.db, clock, generateId: randomUUID },
      { audio: h.transcription!.audio, voicemails: h.transcription!.voicemails });
    const vid = randomUUID();
    h.transcription!.voicemails.add(h.b.tenantId, vid, AUDIO);
    await expect(session.enqueueVoicemail(h.a.tenantId, vid)).rejects.toMatchObject({ code: "NotFound" });
    h.transcription!.voicemails.add(h.a.tenantId, vid, AUDIO);
    await expect(session.enqueueVoicemail(h.a.tenantId, vid))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "consent_required" } });
    h.transcription!.voicemails.allow(h.a.tenantId);
    expect(await session.enqueueVoicemail(h.a.tenantId, vid)).toEqual(await session.enqueueVoicemail(h.a.tenantId, vid));
    expect(await new FakeTranscriptionWorker(httpWorker).runOnce())
      .toMatchObject({ job: { sourceKind: "voicemail", tenantId: h.a.tenantId }, audioBytes: AUDIO.byteLength });
    expect(transcriptionListSchema.parse((await asOwner(h.a, "GET", "", undefined, null)).body).items.find((i) => i.sourceId === vid))
      .toMatchObject({ sourceKind: "voicemail", status: "completed" });
  });
});
