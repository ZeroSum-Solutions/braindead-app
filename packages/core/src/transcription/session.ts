// X-1..X-4, X-7..X-9: transcription member (inbox.drafts) and worker (lease-token) session doors.
import {
  Conflict, MAX_AUDIO_BYTES, NotFound, Refused, TRANSCRIPTION_COMPLETE_ACTION, TRANSCRIPTION_ENQUEUE_ACTION,
  TRANSCRIPTION_FAIL_ACTION, TRANSCRIPTION_JOB_TARGET, TRANSCRIPTION_LEASE_MS, TRANSCRIPTION_MAX_ATTEMPTS,
  TenantDenied, claimedJobSchema, completePayloadSchema, createUploadRequestSchema, enqueuePayloadSchema,
  enqueueRequestSchema, failPayloadSchema, failRequestSchema, transcriptBodySchema, uuidSchema,
  type ActionResult, type ClaimedJob, type CompleteResult, type EnqueueResult, type FailResult,
  type HeartbeatResponse, type TranscriptionDetail, type TranscriptionSummary, type UploadTicket,
} from "@zs/contracts";
import { dispatchAs, memberTx } from "../automation/session-helpers.js";
import {
  actionCommand, clockNow, findLeaseRow, leaseLost, many, one, optIso, requirePlatform,
} from "../automation/worker-loop.js";
import { iso } from "../crm/rows.js";
import { only, toJson } from "../edge/dispatch-util.js";
import { validationError } from "../edge/errors.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch, parseInput, type Authorize, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import { speakersOf, transcriptionActorId, voicemailJobId } from "./handlers.js";
import { audioPath, type AudioObject, type TranscriptionAudioStore, type VoicemailSource } from "./ports.js";

export interface TranscriptionConfig { readonly audio: TranscriptionAudioStore; readonly voicemails?: VoicemailSource }
interface Lease {
  readonly tenantId: string; readonly jobId: string; readonly attempt: number;
  readonly status: string; readonly sourceKind: "media_upload" | "voicemail"; readonly sourceId: string | null;
}
type DetailTranscript = NonNullable<TranscriptionDetail["transcript"]>;
interface JobRow {
  id: string; source_kind: "media_upload" | "voicemail"; source_id: string | null;
  status: TranscriptionSummary["status"]; attempts: number; last_error_code: string | null;
  created_at: Date; completed_at: Date | null; t_id: string | null; t_model_ids: DetailTranscript["modelIds"];
  t_language: string | null; t_duration_ms: number | null; t_speaker_count: number | null;
  t_segments: DetailTranscript["segments"]; t_created_at: Date | null; t_expires_at: Date | null;
}

const JOB_SELECT = `SELECT j.id, j.source_kind, j.source_id, j.status, j.attempts, j.last_error_code, j.created_at, j.completed_at,
  t.id AS t_id, t.model_ids AS t_model_ids, t.language AS t_language, t.duration_ms AS t_duration_ms,
  t.speaker_count AS t_speaker_count, t.segments AS t_segments, t.created_at AS t_created_at, t.expires_at AS t_expires_at
  FROM transcription_jobs j LEFT JOIN transcripts t ON t.tenant_id=j.tenant_id AND t.job_id=j.id`;
const jobFields = (r: JobRow) => ({
  id: r.id, sourceKind: r.source_kind, sourceId: r.source_id, status: r.status, attempts: r.attempts,
  lastErrorCode: r.last_error_code, createdAt: iso(r.created_at), completedAt: optIso(r.completed_at),
});
const memberUploads = (tenantId: string, actorId: string): Authorize => async (tx, binding) => {
  if (binding.actionType !== TRANSCRIPTION_ENQUEUE_ACTION) throw new TenantDenied();
  if ((binding.payload as { sourceKind?: unknown } | null)?.sourceKind !== "media_upload") throw new TenantDenied();
  await requireMember(tx, tenantId, actorId, "inbox.drafts");
};

export function createTranscriptionSession(deps: EdgeDependencies, config: TranscriptionConfig) {
  const now = () => clockNow(deps.clock);
  const readOne = (tenantId: string, jobId: string) =>
    deps.db.tenant(tenantId, (tx) => one<JobRow>(tx, `${JOB_SELECT} WHERE j.tenant_id=$1 AND j.id=$2`, [tenantId, jobId]));
  async function lease(jobId: string, token: string): Promise<Lease | null> {
    const found = await findLeaseRow<{
      tenant_id: string; attempts: number; status: string; source_kind: Lease["sourceKind"]; source_id: string | null;
    }>(deps, "transcription worker", "transcription_jobs",
      "tenant_id, attempts, status, source_kind, source_id", jobId, token);
    if (!found) return null;
    const { row } = found;
    return {
      tenantId: row.tenant_id, jobId: found.id, attempt: row.attempts,
      status: row.status, sourceKind: row.source_kind, sourceId: row.source_id,
    };
  }
  const enqueue = (tenantId: string, run: ReturnType<typeof directDispatch>, jobId: string, key: string, payload: unknown) =>
    run(actionCommand(tenantId, TRANSCRIPTION_ENQUEUE_ACTION, TRANSCRIPTION_JOB_TARGET, jobId, key, toJson(payload)));
  const workerDispatch = async (
    jobId: string, token: string, actionType: string, keySuffix: string, payload: (h: Lease) => unknown,
  ) => {
    const held = await lease(jobId, token);
    if (!held) throw leaseLost();
    const key = `transcript:${held.jobId}:${held.attempt}${keySuffix}`;
    const done = await dispatchAs(deps, held.tenantId, transcriptionActorId(held.tenantId), [actionType],
      actionType, TRANSCRIPTION_JOB_TARGET, held.jobId, key, payload(held));
    return { held, result: done.result };
  };
  const dropAudio = async (l: Pick<Lease, "sourceKind" | "tenantId" | "jobId">) => {
    if (l.sourceKind !== "media_upload") return;
    try { await config.audio.delete(audioPath(l.tenantId, l.jobId)); } catch { /* daily sweep removes it (X-8) */ }
  };

  return {
    forMember(principal: Principal) {
      const tenantId = uuidSchema.parse(principal.tenantId), actorId = uuidSchema.parse(principal.actorId);
      const asMember = memberTx(deps, tenantId, actorId, "inbox.drafts");
      const run = directDispatch(deps, tenantId, actorId, memberUploads(tenantId, actorId), { voicemails: config.voicemails });
      return {
        async createUpload(body: unknown, key: string): Promise<UploadTicket> {
          parseInput(createUploadRequestSchema, body);
          await asMember(async () => undefined);
          const jobId = derivedId(tenantId, key, "transcription_upload"), path = audioPath(tenantId, jobId);
          const signed = await config.audio.signUpload({ path, maxBytes: MAX_AUDIO_BYTES, now: now() });
          return {
            jobId, path, uploadUrl: signed.uploadUrl, method: signed.method,
            expiresAt: iso(signed.expiresAt), maxBytes: MAX_AUDIO_BYTES,
          };
        },
        async enqueue(body: unknown, key: string): Promise<ActionResult & { result: EnqueueResult }> {
          const loose = parseInput(enqueueRequestSchema, body);
          if (loose.sourceKind === "recorded_call")
            throw new Conflict("Recording calls is not available", { reason: "consent_required" });
          if (loose.sourceKind === "voicemail") throw new TenantDenied();
          if (loose.sourceKind !== "media_upload") throw new NotFound();
          if (loose.containsHealthData !== false) throw new Refused(422, "health_data_forbidden", "No health or medical audio");
          if (loose.rightsConfirmed !== true) {
            throw validationError("Invalid request", [
              { path: ["rightsConfirmed"], message: "Confirm you have the right to transcribe this audio" },
            ]);
          }
          if (typeof loose.declaredBytes === "number" && loose.declaredBytes > MAX_AUDIO_BYTES)
            throw new Refused(413, "audio_too_large", "Audio is over the size limit");
          const payload = parseInput(enqueuePayloadSchema, loose);
          if (payload.sourceKind !== "media_upload") throw new TenantDenied();
          await asMember(async () => undefined);
          if (!(await readOne(tenantId, payload.jobId))) {
            const stored = await config.audio.head(audioPath(tenantId, payload.jobId));
            if (!stored) throw new NotFound();
            if (stored.bytes > MAX_AUDIO_BYTES || stored.bytes > payload.declaredBytes)
              throw new Refused(413, "audio_too_large", "Audio is over the size limit");
          }
          return await enqueue(tenantId, run, payload.jobId, key, payload) as ActionResult & { result: EnqueueResult };
        },
        list: (limit: number): Promise<TranscriptionSummary[]> => asMember(async (tx) =>
          (await many<JobRow>(tx,
            `${JOB_SELECT} WHERE j.tenant_id=$1 ORDER BY j.created_at DESC, j.id DESC LIMIT $2`,
            [tenantId, limit])).map((r) => ({
            ...jobFields(r),
            transcript: r.t_id === null ? null : {
              id: r.t_id, language: r.t_language!, durationMs: r.t_duration_ms!, speakerCount: r.t_speaker_count!,
              segmentCount: r.t_segments.length, createdAt: iso(r.t_created_at!), expiresAt: iso(r.t_expires_at!),
            },
          }))),
        async get(jobId: string): Promise<TranscriptionDetail> {
          const id = uuidSchema.safeParse(jobId);
          if (!id.success) throw new NotFound();
          const r = await asMember((tx) => one<JobRow>(tx, `${JOB_SELECT} WHERE j.tenant_id=$1 AND j.id=$2`, [tenantId, id.data]));
          if (!r) throw new NotFound();
          return {
            ...jobFields(r),
            transcript: r.t_id === null ? null : {
              id: r.t_id, modelIds: r.t_model_ids, language: r.t_language!, durationMs: r.t_duration_ms!,
              speakers: speakersOf(r.t_segments), segments: r.t_segments,
              createdAt: iso(r.t_created_at!), expiresAt: iso(r.t_expires_at!),
            },
          };
        },
      };
    },
    async enqueueVoicemail(tenantId: string, voicemailId: string): Promise<ActionResult> {
      const tenant = uuidSchema.parse(tenantId), voicemail = uuidSchema.parse(voicemailId);
      const run = directDispatch(deps, tenant, transcriptionActorId(tenant),
        only(TRANSCRIPTION_ENQUEUE_ACTION), { voicemails: config.voicemails });
      return enqueue(tenant, run, voicemailJobId(tenant, voicemail),
        `transcript:${voicemail}`, { sourceKind: "voicemail", voicemailId: voicemail });
    },
    worker: {
      async claim(): Promise<ClaimedJob | null> {
        const at = now(), stamp = iso(at);
        const { lapsed, claimed } = await requirePlatform(deps.db, "transcription worker")(async (tx) => {
          const rows = await many<{ tenant_id: string; id: string; source_kind: Lease["sourceKind"] }>(tx,
            `SELECT tenant_id, id, source_kind FROM transcription_jobs WHERE status='running' AND lease_expires_at <= $1
               AND attempts >= $2 ORDER BY lease_expires_at, id LIMIT 20 FOR UPDATE SKIP LOCKED`,
            [stamp, TRANSCRIPTION_MAX_ATTEMPTS]);
          for (const j of rows) await tx.query(
            `UPDATE transcription_jobs SET status='dead_letter', last_error_code='lease_expired', updated_at=$3
              WHERE tenant_id=$1 AND id=$2`, [j.tenant_id, j.id, stamp]);
          const due = await one<{ tenant_id: string; id: string }>(tx,
            `SELECT tenant_id, id FROM transcription_jobs WHERE (status IN ('queued','failed') AND next_attempt_at <= $1)
               OR (status='running' AND lease_expires_at <= $1 AND attempts < $2)
             ORDER BY next_attempt_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [stamp, TRANSCRIPTION_MAX_ATTEMPTS]);
          if (!due) return { lapsed: rows, claimed: null };
          const leaseToken = deps.generateId(), expires = iso(new Date(at.getTime() + TRANSCRIPTION_LEASE_MS));
          const row = (await one<{
            tenant_id: string; id: string; source_kind: ClaimedJob["sourceKind"];
            declared_bytes: number | null; attempts: number;
          }>(tx,
            `UPDATE transcription_jobs SET status='running', attempts=attempts+1, lease_token=$3,
               lease_expires_at=$4, updated_at=$5 WHERE tenant_id=$1 AND id=$2
             RETURNING tenant_id, id, source_kind, declared_bytes, attempts`,
            [due.tenant_id, due.id, leaseToken, expires, stamp]))!;
          return { lapsed: rows, claimed: { row, leaseToken, expires } };
        });
        for (const j of lapsed) await dropAudio({ sourceKind: j.source_kind, tenantId: j.tenant_id, jobId: j.id });
        if (!claimed) return null;
        const { row, leaseToken, expires } = claimed;
        return claimedJobSchema.parse({
          id: row.id, tenantId: row.tenant_id, sourceKind: row.source_kind, attempt: row.attempts,
          declaredBytes: row.declared_bytes, leaseToken, leaseExpiresAt: expires,
          audioPath: `/worker/v1/transcription/jobs/${row.id}/audio`,
        });
      },
      async heartbeat(jobId: string, token: string): Promise<HeartbeatResponse> {
        const held = await lease(jobId, token);
        if (!held || held.status !== "running") throw leaseLost();
        const at = now(), expires = iso(new Date(at.getTime() + TRANSCRIPTION_LEASE_MS));
        const updated = await deps.db.tenant(held.tenantId, async (tx) => (await tx.query(
          `UPDATE transcription_jobs SET lease_expires_at=$4, updated_at=$5
            WHERE tenant_id=$1 AND id=$2 AND lease_token=$3 AND status='running'`,
          [held.tenantId, held.jobId, token, expires, iso(at)])).rowCount);
        if (updated !== 1) throw leaseLost();
        return { leaseExpiresAt: expires };
      },
      async audio(jobId: string, token: string): Promise<AudioObject> {
        const held = await lease(jobId, token);
        if (!held || held.status !== "running") throw new NotFound();
        const found = held.sourceKind === "voicemail"
          ? held.sourceId && config.voicemails ? await config.voicemails.open(held.tenantId, held.sourceId) : null
          : await config.audio.read(audioPath(held.tenantId, held.jobId));
        if (!found) throw new NotFound();
        return found;
      },
      async complete(jobId: string, token: string, body: unknown): Promise<CompleteResult> {
        const transcript = parseInput(transcriptBodySchema, body, "transcript");
        const { held, result } = await workerDispatch(jobId, token, TRANSCRIPTION_COMPLETE_ACTION, "",
          (h) => completePayloadSchema.parse({ jobId: h.jobId, attempt: h.attempt, leaseToken: token, transcript }));
        await dropAudio(held);
        return result as CompleteResult;
      },
      async fail(jobId: string, token: string, body: unknown): Promise<FailResult> {
        const { errorCode } = parseInput(failRequestSchema, body);
        const { held, result } = await workerDispatch(jobId, token, TRANSCRIPTION_FAIL_ACTION, ":fail",
          (h) => failPayloadSchema.parse({ jobId: h.jobId, attempt: h.attempt, leaseToken: token, errorCode }));
        const out = result as FailResult;
        if (out.status === "dead_letter") await dropAudio(held);
        return out;
      },
    },
  };
}
export type TranscriptionSession = ReturnType<typeof createTranscriptionSession>;
