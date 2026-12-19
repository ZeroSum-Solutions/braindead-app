// BT-1, BT-11: browser runner port. `execute` is refused in this revision.
import { Conflict, type BrowserClaim, type BrowserEventInput, type BrowserStopReason } from "@zs/contracts";

export interface BrowserHooks {
  beforeStep(): Promise<BrowserStopReason | null>;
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
