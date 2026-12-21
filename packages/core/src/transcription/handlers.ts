// X-1..X-4, X-7..X-9: transcription action handlers through the shared dispatcher.
import {
  Conflict, NotFound, TRANSCRIPTION_COMPLETE_ACTION, TRANSCRIPTION_ENQUEUE_ACTION, TRANSCRIPTION_FAIL_ACTION,
  TRANSCRIPTION_FINAL_ERRORS, TRANSCRIPTION_JOB_TARGET, TRANSCRIPTION_MAX_ATTEMPTS, TenantDenied, ValidationFailed,
  completeCommandSchema, enqueueCommandSchema, failCommandSchema, type JsonValue, type TranscriptSegment,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { assertActorJob, insertUnique, leaseLost, one, targetResolver } from "../automation/worker-loop.js";
import { clockInstant, parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import type { VoicemailSource } from "./ports.js";

export const TRANSCRIPT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const RETRY_BASE_MS = 30_000;
export const transcriptionActorId = (tenantId: string): string => derivedId(tenantId, "transcription-worker", "actor");
export const voicemailJobId = (tenantId: string, voicemailId: string): string =>
  derivedId(tenantId, voicemailId, "transcription_job");
export interface TranscriptionDispatchConfig { readonly voicemails?: VoicemailSource }

export const speakersOf = (segments: readonly TranscriptSegment[]): string[] =>
  [...new Set(segments.flatMap((s) => (s.speaker === null ? [] : [s.speaker])))].sort();

const resolveJob = targetResolver(TRANSCRIPTION_JOB_TARGET, {
  message: "Transcription actions require a transcription_job target", checkTenant: true,
});

interface LeasedJob { status: string; attempts: number; lease_token: string | null }
async function lockLeased(tx: Transaction, tenantId: string, jobId: string, token: string, attempt: number): Promise<LeasedJob> {
  const job = await one<LeasedJob>(tx,
    "SELECT status, attempts, lease_token FROM transcription_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
    [tenantId, jobId]);
  if (!job) throw new NotFound();
  if (job.status !== "running" || job.lease_token !== token || job.attempts !== attempt) throw leaseLost();
  return job;
}

export const enqueueTranscriptionHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now, config }) {
    const { payload: p } = parseOrFail(enqueueCommandSchema, command), tid = binding.tenantId, at = clockInstant(now);
    let jobId: string, sourceId: string | null = null, declaredBytes: number | null = null;
    if (p.sourceKind === "voicemail") {
      if (binding.actorId !== transcriptionActorId(tid)) throw new TenantDenied();
      const vm = (config as TranscriptionDispatchConfig).voicemails;
      if (!vm || !(await vm.find(tx, tid, p.voicemailId))) throw new NotFound();
      if (!(await vm.transcriptionAllowed(tx, tid)))
        throw new Conflict("Voicemail transcription is not turned on", { reason: "consent_required" });
      jobId = voicemailJobId(tid, p.voicemailId); sourceId = p.voicemailId;
    } else { jobId = p.jobId; declaredBytes = p.declaredBytes; }
    if (command.target.id !== jobId) throw new ValidationFailed("The job ID does not match the request");
    await insertUnique(tx, `INSERT INTO transcription_jobs
        (tenant_id,id,source_kind,source_id,declared_bytes,status,attempts,next_attempt_at,requested_by,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'queued',0,$6,$7,$6,$6)`, [tid, jobId, p.sourceKind, sourceId, declaredBytes, at, binding.actorId]);
    return { result: { jobId, status: "queued" } as JsonValue, event: { type: "transcription.job.queued", payload: { jobId } } };
  },
};
export const completeTranscriptionHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now, generateId }) {
    const { payload: p } = parseOrFail(completeCommandSchema, command), tid = binding.tenantId;
    assertActorJob(binding.actorId, transcriptionActorId(tid), command.target.id, p.jobId);
    const at = clockInstant(now);
    await lockLeased(tx, tid, p.jobId, p.leaseToken, p.attempt);
    const job = (await one<{ source_kind: string; source_id: string | null }>(tx,
      "SELECT source_kind, source_id FROM transcription_jobs WHERE tenant_id=$1 AND id=$2", [tid, p.jobId]))!;
    const { transcript: t } = p, transcriptId = generateId();
    await tx.query(`INSERT INTO transcripts
        (tenant_id,id,job_id,source_kind,source_id,attempt,model_ids,language,duration_ms,speaker_count,segments,created_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11::jsonb,$12,$13)`,
    [tid, transcriptId, p.jobId, job.source_kind, job.source_id, p.attempt, JSON.stringify(t.modelIds), t.language, t.durationMs,
      speakersOf(t.segments).length, JSON.stringify(t.segments), at, new Date(now.getTime() + TRANSCRIPT_RETENTION_MS).toISOString()]);
    await tx.query("UPDATE transcription_jobs SET status='completed', last_error_code=NULL, completed_at=$3, updated_at=$3" +
      " WHERE tenant_id=$1 AND id=$2", [tid, p.jobId, at]);
    return { result: { jobId: p.jobId, transcriptId, status: "completed" } as JsonValue,
      event: { type: "transcription.job.completed", payload: { jobId: p.jobId, transcriptId } } };
  },
};
export const failTranscriptionHandler: ActionHandler = {
  resolveTarget: resolveJob,
  async handle({ tx, command, binding, now }) {
    const { payload: p } = parseOrFail(failCommandSchema, command), tid = binding.tenantId;
    assertActorJob(binding.actorId, transcriptionActorId(tid), command.target.id, p.jobId);
    const at = clockInstant(now), job = await lockLeased(tx, tid, p.jobId, p.leaseToken, p.attempt);
    const dead = TRANSCRIPTION_FINAL_ERRORS.includes(p.errorCode) || job.attempts >= TRANSCRIPTION_MAX_ATTEMPTS;
    const status = dead ? "dead_letter" : "failed";
    const nextAttemptAt = dead ? null : new Date(now.getTime() + RETRY_BASE_MS * 2 ** (job.attempts - 1)).toISOString();
    await tx.query(`UPDATE transcription_jobs SET status=$3, last_error_code=$4,
        next_attempt_at=coalesce($5::timestamptz, next_attempt_at), lease_expires_at=$6, updated_at=$6 WHERE tenant_id=$1 AND id=$2`,
    [tid, p.jobId, status, p.errorCode, nextAttemptAt, at]);
    return { result: { jobId: p.jobId, status, nextAttemptAt } as JsonValue,
      event: { type: dead ? "transcription.job.dead_letter" : "transcription.job.failed",
        payload: { jobId: p.jobId, errorCode: p.errorCode } } };
  },
};

export const transcriptionHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TRANSCRIPTION_ENQUEUE_ACTION]: enqueueTranscriptionHandler,
  [TRANSCRIPTION_COMPLETE_ACTION]: completeTranscriptionHandler,
  [TRANSCRIPTION_FAIL_ACTION]: failTranscriptionHandler,
});
