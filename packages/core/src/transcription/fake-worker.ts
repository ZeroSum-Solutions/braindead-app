// TypeScript stand-in for the WhisperX worker, speaking the X-4 job interface.
import type { ClaimedJob, CompleteResult, FailResult, TranscriptBody } from "@zs/contracts";
import type { AudioObject } from "./ports.js";

export interface TranscriptionWorkerApi {
  claim(): Promise<ClaimedJob | null>;
  audio(jobId: string, leaseToken: string): Promise<AudioObject>;
  complete(jobId: string, leaseToken: string, transcript: TranscriptBody): Promise<CompleteResult>;
  fail(jobId: string, leaseToken: string, body: { errorCode: string }): Promise<FailResult>;
}
export const FAKE_TRANSCRIPT: TranscriptBody = Object.freeze({
  modelIds: { asr: "fake-asr", align: "fake-align", diarize: "fake-diarize" },
  language: "en", durationMs: 9000,
  segments: [
    { startMs: 0, endMs: 3000, speaker: "S1", text: "Hello, Halden and Rowe." },
    { startMs: 3200, endMs: 6000, speaker: "S2", text: "Hi, I would like a fitting on Monday." },
    { startMs: 6200, endMs: 9000, speaker: "S1", text: "Monday at nine works." },
  ],
}) as TranscriptBody;
export interface FakeWorkerRun { readonly job: ClaimedJob; readonly audioBytes: number }

export class FakeTranscriptionWorker {
  failWith: string | null = null;
  constructor(private readonly api: TranscriptionWorkerApi, private readonly transcript: TranscriptBody = FAKE_TRANSCRIPT) {}
  async runOnce(): Promise<FakeWorkerRun | null> {
    const job = await this.api.claim();
    if (!job) return null;
    const audio = await this.api.audio(job.id, job.leaseToken);
    if (this.failWith !== null) await this.api.fail(job.id, job.leaseToken, { errorCode: this.failWith });
    else await this.api.complete(job.id, job.leaseToken, this.transcript);
    return { job, audioBytes: audio.bytes };
  }
}
