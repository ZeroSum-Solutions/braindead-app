import { z } from "zod";
import {
  actionOutSchema, cmdSchema, emptyObjectSchema, idSchema, int, intRange, listResponseSchema, obj, storedInstantSchema, str,
} from "./primitives.js";

/** Transcription (transcription.md X-1..X-9). */
export const [
  TRANSCRIPTION_ENQUEUE_ACTION, TRANSCRIPTION_COMPLETE_ACTION, TRANSCRIPTION_FAIL_ACTION, TRANSCRIPTION_JOB_TARGET,
] = ["transcription.job.enqueue", "transcription.job.complete", "transcription.job.fail", "transcription_job"] as const;
export const [MAX_AUDIO_BYTES, MAX_AUDIO_MS, TRANSCRIPTION_MAX_ATTEMPTS, TRANSCRIPTION_LEASE_MS] =
  [100 * 1024 * 1024, 60 * 60 * 1000, 3, 10 * 60 * 1000] as const;
export const TRANSCRIPTION_FINAL_ERRORS: readonly string[] = Object.freeze(["audio_too_large", "audio_too_long", "audio_format"]);
// Capped at 1500 segments so completions fit the 10000-node/262144-char JSON payload limit.
export const AUDIO_CONTAINERS = ["wav", "mp3", "m4a", "ogg", "webm", "flac"] as const;
export const [MAX_TRANSCRIPT_SEGMENTS, MAX_TRANSCRIPT_TEXT, MAX_SEGMENT_TEXT] = [1500, 200_000, 2000] as const;
export const WORKER_ROUTE_PREFIX = "/worker/v1/transcription";
export const LEASE_TOKEN_HEADER = "X-Lease-Token";

/** Door refusal (413/422) not represented by ActionErrorCode. */
export class Refused extends Error {
  constructor(readonly status: 413 | 422, readonly reason: string, message = "Request refused") {
    super(message);
    this.name = "Refused";
  }
}

export const transcriptionSourceKindSchema = z.enum(["media_upload", "voicemail"]);
export const transcriptionStatusSchema = z.enum(["queued", "running", "completed", "failed", "dead_letter"]);
export const createUploadRequestSchema = emptyObjectSchema;
export const uploadTicketSchema = obj({
  jobId: idSchema, path: z.string(), uploadUrl: z.string(), method: z.literal("PUT"), expiresAt: storedInstantSchema, maxBytes: int,
});
export const enqueueUploadPayloadSchema = obj({
  sourceKind: z.literal("media_upload"), jobId: idSchema, declaredBytes: intRange(1, MAX_AUDIO_BYTES),
  rightsConfirmed: z.literal(true), containsHealthData: z.literal(false),
});
export const enqueueVoicemailPayloadSchema = obj({ sourceKind: z.literal("voicemail"), voicemailId: idSchema });
export const enqueuePayloadSchema = z.discriminatedUnion("sourceKind", [enqueueUploadPayloadSchema, enqueueVoicemailPayloadSchema]);
export const enqueueRequestSchema = z.looseObject({ sourceKind: z.string() });
export const enqueueCommandSchema = cmdSchema(TRANSCRIPTION_ENQUEUE_ACTION, TRANSCRIPTION_JOB_TARGET, enqueuePayloadSchema);
export const enqueueResultSchema = obj({ jobId: idSchema, status: transcriptionStatusSchema });
export const enqueueOutputSchema = actionOutSchema(enqueueResultSchema);

export const transcriptSegmentSchema = obj({
  startMs: intRange(0, MAX_AUDIO_MS), endMs: intRange(0, MAX_AUDIO_MS),
  speaker: z.string().regex(/^S[1-9]$/).nullable(), text: str(1, MAX_SEGMENT_TEXT),
}).refine((s) => s.endMs >= s.startMs, { path: ["endMs"], message: "A segment ends after it starts" });
const modelId = str(1, 200).regex(/^[A-Za-z0-9][A-Za-z0-9._\/:@+-]*$/, "Not a model ID");
export const transcriptBodySchema = obj({
  modelIds: obj({ asr: modelId, align: modelId, diarize: modelId }),
  language: z.string().regex(/^[a-z]{2,8}$/), durationMs: intRange(0, MAX_AUDIO_MS),
  segments: z.array(transcriptSegmentSchema).max(MAX_TRANSCRIPT_SEGMENTS).superRefine((segments, ctx) => {
    for (let i = 1; i < segments.length; i += 1)
      if (segments[i]!.startMs < segments[i - 1]!.startMs)
        ctx.addIssue({ code: "custom", path: [i, "startMs"], message: "Segments are in time order" });
    if (segments.reduce((n, s) => n + s.text.length, 0) > MAX_TRANSCRIPT_TEXT)
      ctx.addIssue({ code: "custom", message: "Transcript text is too long" });
  }),
});
export type TranscriptBody = z.infer<typeof transcriptBodySchema>;

const workerJobBase = { jobId: idSchema, attempt: intRange(1, TRANSCRIPTION_MAX_ATTEMPTS), leaseToken: idSchema };
export const completePayloadSchema = obj({ ...workerJobBase, transcript: transcriptBodySchema });
export const completeCommandSchema = cmdSchema(TRANSCRIPTION_COMPLETE_ACTION, TRANSCRIPTION_JOB_TARGET, completePayloadSchema);
export const errorCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const failRequestSchema = obj({ errorCode: errorCodeSchema });
export const failPayloadSchema = obj({ ...workerJobBase, errorCode: errorCodeSchema });
export const failCommandSchema = cmdSchema(TRANSCRIPTION_FAIL_ACTION, TRANSCRIPTION_JOB_TARGET, failPayloadSchema);
export const completeResultSchema = obj({ jobId: idSchema, transcriptId: idSchema, status: z.literal("completed") });
export const failResultSchema = obj({
  jobId: idSchema, status: z.enum(["failed", "dead_letter"]), nextAttemptAt: storedInstantSchema.nullable(),
});
export const claimedJobSchema = obj({
  id: idSchema, tenantId: idSchema, sourceKind: transcriptionSourceKindSchema, attempt: int,
  declaredBytes: int.nullable(), leaseToken: idSchema, leaseExpiresAt: storedInstantSchema, audioPath: z.string(),
});
export const claimResponseSchema = obj({ job: claimedJobSchema.nullable() });
export const heartbeatResponseSchema = obj({ leaseExpiresAt: storedInstantSchema });
export const transcriptionJobFields = {
  id: idSchema, sourceKind: transcriptionSourceKindSchema, sourceId: idSchema.nullable(), status: transcriptionStatusSchema,
  attempts: int, lastErrorCode: z.string().nullable(), createdAt: storedInstantSchema, completedAt: storedInstantSchema.nullable(),
};
const transcriptMeta = {
  id: idSchema, language: z.string(), durationMs: int, createdAt: storedInstantSchema, expiresAt: storedInstantSchema,
};
export const transcriptionSummarySchema = obj({
  ...transcriptionJobFields, transcript: obj({ ...transcriptMeta, speakerCount: int, segmentCount: int }).nullable(),
});
export type TranscriptionSummary = z.infer<typeof transcriptionSummarySchema>;
export const transcriptionListSchema = listResponseSchema(transcriptionSummarySchema);
export const listTranscriptionsQuerySchema = obj({ limit: z.coerce.number().int().min(1).max(100).default(50) });
export const transcriptionDetailSchema = obj({
  ...transcriptionJobFields,
  transcript: obj({
    ...transcriptMeta, modelIds: obj({ asr: z.string(), align: z.string(), diarize: z.string() }),
    speakers: z.array(z.string()), segments: z.array(transcriptSegmentSchema),
  }).nullable(),
});
export type TranscriptionDetail = z.infer<typeof transcriptionDetailSchema>;
export type ClaimedJob = z.infer<typeof claimedJobSchema>; export type CompleteResult = z.infer<typeof completeResultSchema>;
export type EnqueueResult = z.infer<typeof enqueueResultSchema>; export type FailResult = z.infer<typeof failResultSchema>;
export type HeartbeatResponse = z.infer<typeof heartbeatResponseSchema>;
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>; export type UploadTicket = z.infer<typeof uploadTicketSchema>;
