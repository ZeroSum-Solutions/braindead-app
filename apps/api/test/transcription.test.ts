import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  claimResponseSchema, MAX_AUDIO_BYTES, transcriptionDetailSchema, transcriptionListSchema, uploadTicketSchema, type ClaimedJob,
} from "@zs/contracts";
import {
  createTranscriptionSession, FAKE_TRANSCRIPT, FakeTranscriptionWorker, type AudioObject, type TranscriptionWorkerApi,
} from "@zs/core";
import { WORKER_TOKEN } from "./helpers.js";
import { authHdr, call, countRows, expectErr, manualClock, NOW, oc, useHarness, type TenantSetup } from "./setup/t11-helpers.js";

const [mc, AUDIO] = [manualClock(NOW), new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])];
const getH = useHarness({ transcription: true, clock: mc.clock });
const asOwner = (t: TenantSetup, method: string, path: string, body?: unknown, key: string | null = randomUUID()) =>
  call(getH().app, method, `/v1/transcriptions${path}`, {
    token: t.token, ...(body === undefined ? {} : { body }), ...(key === null ? {} : { key }),
  });
const detail = async (t: TenantSetup, id: string) =>
  transcriptionDetailSchema.parse((await asOwner(t, "GET", `/${id}`, undefined, null)).body);
async function upload(t: TenantSetup, bytes = AUDIO) {
  const res = await asOwner(t, "POST", "/uploads", {});
  const ticket = uploadTicketSchema.parse(res.body);
  expect([res.status, ticket.path]).toEqual([201, `audio/${t.tenantId}/${ticket.jobId}`]);
  getH().transcription!.audio.put(ticket.path, bytes);
  const enqueued = await asOwner(t, "POST", "", {
    sourceKind: "media_upload", jobId: ticket.jobId, declaredBytes: bytes.byteLength, rightsConfirmed: true, containsHealthData: false,
  });
  return { ticket, enqueued };
}
const worker = (path: string, opts: { method?: string; token?: string | null; lease?: string; body?: unknown } = {}) =>
  call(getH().app, opts.method ?? "POST", `/worker/v1/transcription${path}`, {
    ...(opts.token === null ? {} : { token: opts.token ?? WORKER_TOKEN }),
    ...(opts.lease ? { headers: { "X-Lease-Token": opts.lease } } : {}), ...(opts.body === undefined ? {} : { body: opts.body }),
  });
const wJob = (j: { id: string; leaseToken: string }, op: "audio" | "heartbeat" | "complete" | "fail", body?: unknown) =>
  worker(`/jobs/${j.id}/${op}`, { method: op === "audio" ? "GET" : "POST", lease: j.leaseToken, ...(body === undefined ? {} : { body }) });
const claim = async (): Promise<ClaimedJob | null> => claimResponseSchema.parse((await worker("/claim")).body).job;
const countJob = (table: "transcripts" | "transcription_jobs", tid: string, col: "job_id" | "id", jobId: string) =>
  countRows(getH(), table, `tenant_id=$1 AND ${col}=$2`, [tid, jobId]);

const httpWorker: TranscriptionWorkerApi = {
  claim,
  async audio(jobId, leaseToken): Promise<AudioObject> {
    const res = await getH().app.request(`/worker/v1/transcription/jobs/${jobId}/audio`,
      { headers: { ...authHdr(WORKER_TOKEN), "X-Lease-Token": leaseToken } });
    if (res.status !== 200) throw new Error(`audio ${res.status}`);
    const body = new Uint8Array(await res.arrayBuffer());
    return { body, bytes: body.byteLength, contentType: res.headers.get("Content-Type") ?? "" };
  },
  async complete(jobId, leaseToken, transcript) {
    const res = await wJob({ id: jobId, leaseToken }, "complete", transcript);
    if (res.status !== 200) throw new Error(`complete ${res.status}`);
    return res.body;
  },
  async fail(jobId, leaseToken, body) {
    const res = await wJob({ id: jobId, leaseToken }, "fail", body);
    if (res.status !== 200) throw new Error(`fail ${res.status}`);
    return res.body;
  },
};

describe("transcription (X-1..X-4, X-7..X-9)", () => {
  it("refuses invalid/forbidden uploads, completes with 2 speakers, deletes audio, replays enqueue key", async () => {
    const [h, jobId] = [getH(), randomUUID()];
    const base = { sourceKind: "media_upload", jobId, declaredBytes: AUDIO.byteLength, containsHealthData: false };
    for (const [body, key, status, code, reason] of [
      [{ sourceKind: "recorded_call", jobId: randomUUID() }, randomUUID(), 409, "Conflict", "consent_required"],
      [{ sourceKind: "bogus", jobId: randomUUID() }, randomUUID(), 404], [{ ...base }, randomUUID(), 400, "ValidationFailed"],
      [{ ...base, rightsConfirmed: true, declaredBytes: MAX_AUDIO_BYTES + 1 }, randomUUID(), 413, undefined, "audio_too_large"],
      [{ ...base, rightsConfirmed: true }, randomUUID(), 404], [{ sourceKind: "voicemail", voicemailId: randomUUID() }, randomUUID(), 403],
      [{ sourceKind: "media_upload" }, null, 400],
    ] as [unknown, string | null, number, string?, string?][]) {
      const res = await asOwner(h.a, "POST", "", body, key);
      if (code || reason) expectErr(res, status, code, reason); else expect(res.status).toBe(status);
      if (status === 400 && key) expect(JSON.stringify(res.body)).toContain("rightsConfirmed");
    }
    h.transcription!.audio.put(`audio/${h.a.tenantId}/${jobId}`, AUDIO);
    const noHealth = { sourceKind: "media_upload", jobId, declaredBytes: AUDIO.byteLength, rightsConfirmed: true };
    for (const flag of [{}, { containsHealthData: true }, { containsHealthData: "no" }])
      expectErr(await asOwner(h.a, "POST", "", { ...noHealth, ...flag }), 422, "ValidationFailed", "health_data_forbidden");
    expect([(await asOwner(h.a, "POST", "", { ...base, rightsConfirmed: true, declaredBytes: 2 })).status,
      (await asOwner(h.a, "GET", "", undefined, null)).body]).toEqual([413, { items: [] }]);

    const { ticket, enqueued } = await upload(h.a);
    expect([enqueued.status, enqueued.body.result, await detail(h.a, ticket.jobId)])
      .toEqual([201, { jobId: ticket.jobId, status: "queued" },
      oc({ id: ticket.jobId, status: "queued", attempts: 0, transcript: null })]);
    const run = await new FakeTranscriptionWorker(httpWorker).runOnce();
    expect([run?.job, run?.audioBytes, await detail(h.a, ticket.jobId),
      transcriptionListSchema.parse((await asOwner(h.a, "GET", "", undefined, null)).body).items[0],
      h.transcription!.audio.objects.has(ticket.path), await claim()]).toEqual([
      oc({ id: ticket.jobId, tenantId: h.a.tenantId, attempt: 1, sourceKind: "media_upload" }), AUDIO.byteLength,
      oc({ status: "completed", attempts: 1, completedAt: NOW, transcript: oc({
        language: "en", durationMs: 9000, speakers: ["S1", "S2"], modelIds: FAKE_TRANSCRIPT.modelIds,
        expiresAt: new Date(mc.now() + 90 * 24 * 3600 * 1000).toISOString(), segments: FAKE_TRANSCRIPT.segments }) }),
      oc({ id: ticket.jobId, status: "completed", transcript: oc({ speakerCount: 2, segmentCount: 3 }) }), false, null]);

    const [j2, key] = [randomUUID(), randomUUID()];
    h.transcription!.audio.put(`audio/${h.a.tenantId}/${j2}`, AUDIO);
    const body = { sourceKind: "media_upload", jobId: j2, declaredBytes: AUDIO.byteLength,
      rightsConfirmed: true, containsHealthData: false };
    const first = await asOwner(h.a, "POST", "", body, key);
    expect([first.status, (await asOwner(h.a, "POST", "", body, key)).body, (await asOwner(h.a, "POST", "", body)).status,
      await countJob("transcription_jobs", h.a.tenantId, "id", j2)]).toEqual([201, first.body, 409, 1]);
    await wJob((await claim())!, "fail", { errorCode: "audio_format" });
  });

  it("enforces lease tokens, replays completion once, validates schema, and dead-letters retries/leases", async () => {
    const [h, { ticket }] = [getH(), await upload(getH().a)];
    const first = (await claim())!;
    mc.advance(10 * 60_000 + 1_000);
    const second = (await claim())!;
    expect([second.id, second.attempt, second.leaseToken === first.leaseToken]).toEqual([ticket.jobId, 2, false]);
    expectErr(await wJob(first, "complete", FAKE_TRANSCRIPT), 409, "Conflict", "lease_lost");
    expect([(await wJob(first, "heartbeat")).status, (await wJob(first, "audio")).status,
      await countJob("transcripts", h.a.tenantId, "job_id", first.id), (await wJob(second, "heartbeat")).body.leaseExpiresAt])
      .toEqual([409, 404, 0, new Date(mc.now() + 10 * 60_000).toISOString()]);
    for (const bad of [{ ...FAKE_TRANSCRIPT, segments: [...FAKE_TRANSCRIPT.segments].reverse() },
      { ...FAKE_TRANSCRIPT, segments: [{ startMs: 0, endMs: 1, speaker: "S10", text: "x" }] },
      { ...FAKE_TRANSCRIPT, segments: [{ startMs: 0, endMs: 1, speaker: null, text: "x".repeat(2001) }] },
      { ...FAKE_TRANSCRIPT, durationMs: 3_600_001 }, { ...FAKE_TRANSCRIPT, extra: true }])
      expect((await wJob(second, "complete", bad)).status).toBe(400);
    const done = await wJob(second, "complete", FAKE_TRANSCRIPT);
    expect([done.status, (await wJob(second, "complete", FAKE_TRANSCRIPT)).body,
      await countJob("transcripts", h.a.tenantId, "job_id", second.id),
      (await wJob(second, "heartbeat")).status, (await wJob(second, "audio")).status]).toEqual([200, done.body, 1, 409, 404]);

    const [t1, failing] = [(await upload(h.a)).ticket, new FakeTranscriptionWorker(httpWorker)];
    failing.failWith = "model_crash";
    expect([(await failing.runOnce())?.job, await detail(h.a, t1.jobId), await claim()]).toEqual([
      oc({ id: t1.jobId, attempt: 1 }), oc({ status: "failed", attempts: 1, lastErrorCode: "model_crash" }), null]);
    mc.advance(30_000);
    expect((await failing.runOnce())?.job).toMatchObject({ id: t1.jobId, attempt: 2 });
    mc.advance(59_000);
    expect(await claim()).toBeNull();
    mc.advance(1_000);
    expect([(await failing.runOnce())?.job, await detail(h.a, t1.jobId)]).toEqual([
      oc({ id: t1.jobId, attempt: 3 }), oc({ status: "dead_letter", attempts: 3, lastErrorCode: "model_crash", transcript: null })]);
    mc.advance(60_000);
    expect([await claim(), h.transcription!.audio.objects.has(t1.path)]).toEqual([null, false]);

    const t2 = (await upload(h.a)).ticket;
    failing.failWith = "audio_too_long";
    await failing.runOnce();
    expect(await detail(h.a, t2.jobId)).toMatchObject({ status: "dead_letter", attempts: 1, lastErrorCode: "audio_too_long" });
    const t3 = (await upload(h.a)).ticket;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(await claim()).toMatchObject({ id: t3.jobId, attempt });
      mc.advance(10 * 60_000 + 1_000);
    }
    expect([await claim(), h.transcription!.audio.objects.has(t3.path), await detail(h.a, t3.jobId)])
      .toEqual([null, false, oc({ status: "dead_letter", attempts: 3, lastErrorCode: "lease_expired" })]);
  });

  it("enforces worker/member auth separation, tenant job/lease isolation, and voicemail consent/idempotency", async () => {
    const [h, id] = [getH(), randomUUID()];
    for (const [m, p] of [["POST", "/claim"], ["GET", `/jobs/${id}/audio`], ["POST", `/jobs/${id}/heartbeat`],
      ["POST", `/jobs/${id}/complete`], ["POST", `/jobs/${id}/fail`]] as const)
      for (const tok of ["wrong-token-" + "x".repeat(32), "", null])
        expectErr(await worker(p, { method: m, token: tok, body: m === "POST" ? {} : undefined }), 401, "Unauthorized");
    expect([(await worker("/claim", { token: h.a.token })).status,
      (await call(h.app, "GET", "/v1/transcriptions", { token: WORKER_TOKEN })).status]).toEqual([401, 401]);

    const [a, b] = [await upload(h.a), await upload(h.b)];
    expect([(await asOwner(h.b, "GET", `/${a.ticket.jobId}`, undefined, null)).status,
      transcriptionListSchema.parse((await asOwner(h.b, "GET", "", undefined, null)).body).items.map((i) => i.id)])
      .toEqual([404, [b.ticket.jobId]]);
    const jobs = [(await claim())!, (await claim())!];
    const [lA, lB] = [jobs.find((j) => j.tenantId === h.a.tenantId)!, jobs.find((j) => j.tenantId === h.b.tenantId)!];
    const badLease = { id: lB.id, leaseToken: lA.leaseToken };
    expect([(await wJob(badLease, "audio")).status, (await wJob(badLease, "complete", FAKE_TRANSCRIPT)).status,
      (await wJob(badLease, "heartbeat")).status, (await httpWorker.audio(lA.id, lA.leaseToken)).bytes])
      .toEqual([404, 409, 409, AUDIO.byteLength]);
    await httpWorker.complete(lA.id, lA.leaseToken, FAKE_TRANSCRIPT);
    await httpWorker.complete(lB.id, lB.leaseToken, FAKE_TRANSCRIPT);
    expect([(await asOwner(h.b, "GET", `/${lA.id}`, undefined, null)).status, (await detail(h.b, lB.id)).status])
      .toEqual([404, "completed"]);

    const [session, vid] = [createTranscriptionSession({ db: h.database.db, clock: mc.clock, generateId: randomUUID },
      { audio: h.transcription!.audio, voicemails: h.transcription!.voicemails }), randomUUID()];
    h.transcription!.voicemails.add(h.b.tenantId, vid, AUDIO);
    await expect(session.enqueueVoicemail(h.a.tenantId, vid)).rejects.toMatchObject({ code: "NotFound" });
    h.transcription!.voicemails.add(h.a.tenantId, vid, AUDIO);
    await expect(session.enqueueVoicemail(h.a.tenantId, vid))
      .rejects.toMatchObject({ code: "Conflict", details: { reason: "consent_required" } });
    h.transcription!.voicemails.allow(h.a.tenantId);
    expect(await session.enqueueVoicemail(h.a.tenantId, vid)).toEqual(await session.enqueueVoicemail(h.a.tenantId, vid));
    expect([await new FakeTranscriptionWorker(httpWorker).runOnce(),
      transcriptionListSchema.parse((await asOwner(h.a, "GET", "", undefined, null)).body).items.find((i) => i.sourceId === vid)])
      .toEqual([oc({ job: oc({ sourceKind: "voicemail", tenantId: h.a.tenantId }), audioBytes: AUDIO.byteLength }),
        oc({ sourceKind: "voicemail", status: "completed" })]);
  });
});
