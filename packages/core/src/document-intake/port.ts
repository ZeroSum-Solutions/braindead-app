// DL-3, DL-8, DL-9, DL-16: Docling extraction port and tenant-scoped PDF file store.
import type { DoclingResult } from "@zs/contracts";

export interface DoclingInput {
  readonly tenantId: string; readonly jobId: string; readonly fileSha256: string;
  readonly bytes: Uint8Array; readonly maxPages: number;
}
export interface DoclingPort { extract(input: DoclingInput): Promise<DoclingResult> }
export class DoclingLimitError extends Error {
  constructor(readonly reason: "too_many_pages" | "timeout") { super(reason); this.name = "DoclingLimitError"; }
}
/** DL-3, DL-16: server-built path; deleted only by the 30-day sweep (never on failed insert, ZSB-13). */
export interface IntakeFileStore {
  put(path: string, bytes: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array | null>;
  delete(path: string): Promise<void>;
}
export const intakeFilePath = (tenantId: string, jobId: string, fileSha256: string): string =>
  `t/${tenantId}/intake/${jobId}/${fileSha256}.pdf`;

export class InMemoryIntakeFileStore implements IntakeFileStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly deleted: string[] = [];
  async put(path: string, bytes: Uint8Array) { this.objects.set(path, new Uint8Array(bytes)); }
  async read(path: string) { const f = this.objects.get(path); return f ? new Uint8Array(f) : null; }
  async delete(path: string) { this.deleted.push(path); this.objects.delete(path); }
}
