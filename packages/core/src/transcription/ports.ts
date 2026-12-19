// X-1, X-2, X-4, X-8: audio storage and voicemail source ports, plus in-memory test doubles.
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
