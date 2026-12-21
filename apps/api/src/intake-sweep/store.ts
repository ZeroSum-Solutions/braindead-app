// Intake PDF file store over R2 (document-intake.md DL-3, DL-16).
import type { SiteObjectStore } from "@zs/contracts";
import { SiteStoreUnavailable, type IntakeFileStore } from "@zs/core";

const unavailable = (cause: unknown): never => { throw new SiteStoreUnavailable({ cause }); };

export const createIntakeFileStore = (objects: SiteObjectStore): IntakeFileStore => ({
  put: async (path, bytes) => { await objects.put(path, bytes, { contentType: "application/pdf" }).catch(unavailable); },
  read: async (path) => (await objects.get(path).catch(unavailable))?.body ?? null,
  delete: async (path) => { await objects.delete(path); },
});
