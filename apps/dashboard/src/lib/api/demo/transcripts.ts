/** Demo transcripts (transcription.md X-7): queued, completed voicemail, and dead-letter upload. */
import * as C from "@zs/contracts";
import { ApiError } from "../errors";
import type { TranscriptionApi } from "../types";
import * as S from "./shared";

export const DEMO_TRANSCRIPT_JOB_ID = "7d1e4c20-5a3b-4f6e-9d28-0c5b7a9e1f31";
export const DEMO_QUEUED_JOB_ID = "7d1e4c20-5a3b-4f6e-9d28-0c5b7a9e1f32";
export const DEMO_DEAD_JOB_ID = "7d1e4c20-5a3b-4f6e-9d28-0c5b7a9e1f33";
const TRANSCRIPT_ID = "8e2f5d31-6b4c-4a7f-8e39-1d6c8bae2042", VOICEMAIL_ID = "9f3a6e42-7c5d-4b80-9f4a-2e7d9cbf3153";
const SEGMENTS: C.TranscriptSegment[] = [
  { startMs: 0, endMs: 4200, speaker: "S1", text: "Hi, this is Linnea. I am calling about the sapphire halo ring." },
  { startMs: 4600, endMs: 7800, speaker: "S2", text: "Thanks for calling Halden and Rowe. Which size are you after?" },
  { startMs: 8100, endMs: 11000, speaker: "S1", text: "A size six. Could I come in on Saturday?" },
];
const MODEL_IDS = { asr: "large-v3", align: "wav2vec2-large-960h-lv60-self", diarize: "pyannote/speaker-diarization-community-1" };

export function createDemoTranscripts(options: { clock?: S.DemoClock; latencyMs?: number } = {}): TranscriptionApi {
  const clock = S.clockOf(options.clock), wait = S.createWait(options.latencyMs ?? 0);
  const ago = (ms: number) => S.isoAt(clock.now(), -ms);
  const base = (p: Partial<C.TranscriptionDetail> & Pick<C.TranscriptionDetail, "id" | "sourceKind" | "status" | "createdAt">) =>
    C.transcriptionDetailSchema.parse({ sourceId: null, attempts: 0, lastErrorCode: null, completedAt: null, transcript: null, ...p });
  const details = (): C.TranscriptionDetail[] => [
    base({ id: DEMO_QUEUED_JOB_ID, sourceKind: "media_upload", status: "queued", createdAt: ago(S.MIN_MS) }),
    base({
      id: DEMO_TRANSCRIPT_JOB_ID, sourceKind: "voicemail", sourceId: VOICEMAIL_ID, status: "completed", attempts: 1,
      createdAt: ago(S.HOUR_MS), completedAt: ago(59 * S.MIN_MS),
      transcript: {
        id: TRANSCRIPT_ID, modelIds: MODEL_IDS, language: "en", durationMs: 11_000, speakers: ["S1", "S2"],
        segments: SEGMENTS, createdAt: ago(59 * S.MIN_MS), expiresAt: ago(-90 * S.DAY_MS + 59 * S.MIN_MS),
      },
    }),
    base({ id: DEMO_DEAD_JOB_ID, sourceKind: "media_upload", status: "dead_letter", attempts: 3,
      lastErrorCode: "audio_format", createdAt: ago(2 * S.DAY_MS) }),
  ];
  return {
    listTranscriptions: async () => {
      await wait();
      return details().map(({ transcript: t, ...job }) => C.transcriptionSummarySchema.parse({
        ...job,
        transcript: t && {
          id: t.id, language: t.language, durationMs: t.durationMs, speakerCount: t.speakers.length,
          segmentCount: t.segments.length, createdAt: t.createdAt, expiresAt: t.expiresAt,
        },
      }));
    },
    getTranscription: async (id) => {
      await wait();
      const found = details().find((d) => d.id === id);
      if (!found) throw new ApiError("not_found", "We could not find that transcript.", 404, "NotFound");
      return found;
    },
  };
}
