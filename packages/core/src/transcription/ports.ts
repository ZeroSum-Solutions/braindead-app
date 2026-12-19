// X-1, X-2, X-4, X-8: audio storage/voicemail ports, test doubles, and fake WhisperX worker.
import type { ClaimedJob, CompleteResult, FailResult, TranscriptBody } from "@zs/contracts";
import type { Transaction } from "@zs/db";

export interface AudioObject {
  readonly body: Uint8Array | ReadableStream<Uint8Array>; readonly bytes: number; readonly contentType: string;
}
export interface SignedUpload { readonly uploadUrl: string; readonly method: "PUT"; readonly expiresAt: Date }
export interface TranscriptionAudioStore {
  signUpload(input: { readonly path: string; readonly maxBytes: number; readonly now: Date }): Promise<SignedUpload>;
  head(path: string): Promise<{ readonly bytes: number } | null>;
  read(path: string): Promise<AudioObject | null>;
  delete(path: string): Promise<void>;
}
export interface VoicemailSource {
  find(tx: Transaction, tenantId: string, voicemailId: string): Promise<boolean>;
  open(tenantId: string, voicemailId: string): Promise<AudioObject | null>;
  /** X-2: opt-in enabled and owner attested no health info is taken by phone. */
  transcriptionAllowed(tx: Transaction, tenantId: string): Promise<boolean>;
}
export const audioPath = (tenantId: string, jobId: string): string => `audio/${tenantId}/${jobId}`;
export class InMemoryAudioStore implements TranscriptionAudioStore {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  readonly deleted: string[] = [];
  async signUpload({ path, now }: { path: string; maxBytes: number; now: Date }): Promise<SignedUpload> {
    return { uploadUrl: `https://audio.example.test/${path}`, method: "PUT", expiresAt: new Date(now.getTime() + 15 * 60_000) };
  }
  put(path: string, bytes: Uint8Array, contentType = "audio/wav") { this.objects.set(path, { bytes, contentType }); }
  async head(path: string) { const f = this.objects.get(path); return f ? { bytes: f.bytes.byteLength } : null; }
  async read(path: string): Promise<AudioObject | null> {
    const f = this.objects.get(path);
    return f ? { body: f.bytes, bytes: f.bytes.byteLength, contentType: f.contentType } : null;
  }
  async delete(path: string) { this.deleted.push(path); this.objects.delete(path); }
}
export class InMemoryVoicemails implements VoicemailSource {
  private readonly items = new Map<string, Uint8Array>();
  private readonly allowed = new Set<string>();
  allow(tenantId: string, on = true) { if (on) this.allowed.add(tenantId); else this.allowed.delete(tenantId); }
  async transcriptionAllowed(_tx: Transaction, tenantId: string) { return this.allowed.has(tenantId); }
  add(tenantId: string, voicemailId: string, bytes: Uint8Array) { this.items.set(`${tenantId}/${voicemailId}`, bytes); }
  async find(_tx: Transaction, tenantId: string, voicemailId: string) { return this.items.has(`${tenantId}/${voicemailId}`); }
  async open(tenantId: string, voicemailId: string): Promise<AudioObject | null> {
    const bytes = this.items.get(`${tenantId}/${voicemailId}`);
    return bytes ? { body: bytes, bytes: bytes.byteLength, contentType: "audio/wav" } : null;
  }
}
export interface TranscriptionWorkerApi {
  claim(): Promise<ClaimedJob | null>; audio(jobId: string, leaseToken: string): Promise<AudioObject>;
  complete(jobId: string, leaseToken: string, transcript: TranscriptBody): Promise<CompleteResult>;
  fail(jobId: string, leaseToken: string, body: { errorCode: string }): Promise<FailResult>;
}
export const FAKE_TRANSCRIPT: TranscriptBody = Object.freeze({
  modelIds: { asr: "fake-asr", align: "fake-align", diarize: "fake-diarize" }, language: "en", durationMs: 9000,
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
