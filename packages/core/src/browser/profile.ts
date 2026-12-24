// BT-1, BT-6, BT-11, BT-13: profile path, artifact key/store, and browser runner port (`execute` disabled).
import { isAbsolute, join } from "node:path";
import {
  Conflict, uuidSchema, ValidationFailed, type BrowserAdmission, type BrowserClaim, type BrowserEventInput, type BrowserStopReason,
} from "@zs/contracts";

export function profilePath(browserRoot: string, tenantId: string, targetId: string): string {
  if (!isAbsolute(browserRoot)) throw new ValidationFailed("BROWSER_ROOT must be an absolute path");
  const tenant = uuidSchema.safeParse(tenantId), target = uuidSchema.safeParse(targetId);
  if (!tenant.success || !target.success) throw new ValidationFailed("A profile path needs a tenant UUID and a target UUID");
  return join(browserRoot, tenant.data.toLowerCase(), target.data.toLowerCase(), "profile");
}
export const artifactKey = (tenantId: string, runId: string, artifactId: string, ext: "pdf" | "png") =>
  `tenants/${tenantId}/browser-runs/${runId}/${artifactId}.${ext}`;

export interface BrowserHooks {
  beforeStep(): Promise<BrowserAdmission>;
  /** `input.step` is the number that `beforeStep` gave this step: a report that is sent again later still names its own step. */
  recordStep(input: BrowserEventInput): Promise<{ readonly seq: number; readonly stop: BrowserStopReason | null }>;
  saveArtifact(input: { readonly kind: "invoice_pdf" | "screenshot"; readonly name: string; readonly bytes: Uint8Array }):
    Promise<{ readonly id: string; readonly duplicate: boolean }>;
}
export interface BrowserPlanCommand { readonly claim: BrowserClaim; readonly profileDir: string; readonly hooks: BrowserHooks }
export type BrowserPlanOutcome =
  | { readonly outcome: "read_done"; readonly steps: number; readonly artifacts: number }
  | { readonly outcome: "submit_ready" }
  | { readonly outcome: "stopped"; readonly reason: BrowserStopReason; readonly steps: number };
export interface BrowserExecuteCommand { readonly runId: string; readonly approvalId: string }
export interface BrowserRunner {
  plan(command: BrowserPlanCommand, signal?: AbortSignal): Promise<BrowserPlanOutcome>;
  execute(command: BrowserExecuteCommand, signal?: AbortSignal): Promise<never>;
}
export function refuseWriteTasks(): never {
  throw new Conflict("Write tasks are disabled", { reason: "write_tasks_disabled" });
}

export interface BrowserArtifactStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ readonly bytes: Uint8Array; readonly contentType: string } | null>;
}
export interface MemoryArtifactStore extends BrowserArtifactStore { keys(): string[] }
export function createMemoryArtifactStore(): MemoryArtifactStore {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    put: async (key, bytes, contentType) => { objects.set(key, { bytes: new Uint8Array(bytes), contentType }); },
    get: async (key) => { const f = objects.get(key); return f ? { bytes: new Uint8Array(f.bytes), contentType: f.contentType } : null; },
    keys: () => [...objects.keys()],
  };
}
