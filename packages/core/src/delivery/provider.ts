// M3d delivery ports (delivery.md D-6, D-7, D-8).
import type { DeliveryChannel } from "@zs/contracts";
import type { Transaction } from "@zs/db";

export interface ProviderSendRequest {
  readonly idempotencyKey: string; readonly channel: DeliveryChannel; readonly to: string;
  readonly subject: string | null; readonly text: string; readonly headers: Readonly<Record<string, string>>;
  readonly tenantId: string; readonly deliveryId: string;
}
export type ProviderSendOutcome =
  | { readonly status: "accepted"; readonly providerMessageId: string }
  | { readonly status: "rejected" | "failed" | "uncertain"; readonly code: string };
export type ProviderLookupOutcome =
  | { readonly status: "accepted"; readonly providerMessageId: string }
  | { readonly status: "not_found" }
  | { readonly status: "unknown"; readonly code: string };
export interface ProviderLookupOptions { readonly signal: AbortSignal; readonly tenantId: string; readonly deliveryId: string }

export interface DeliveryProvider {
  readonly name: string;
  /** 0 = provider drops no repeats: worker never resends after an unknown outcome (D-8 rev 4). */
  readonly dedupeWindowMs: number;
  readonly outcomeWaitMs?: number;
  send(request: ProviderSendRequest, options: { readonly signal: AbortSignal }): Promise<ProviderSendOutcome>;
  lookup?(idempotencyKey: string, options: ProviderLookupOptions): Promise<ProviderLookupOutcome>;
}

export type ApprovalStanding = "approved" | "revoked" | "missing";
export interface DeliveryApprovals {
  check(tx: Transaction, input: {
    readonly tenantId: string; readonly actionId: string; readonly messageId: string; readonly contentDigest: string;
  }): Promise<ApprovalStanding>;
}

type StoredStanding = "pending" | "approved" | "rejected" | "revoked" | "expired";
export type ApprovalRecordCheck =
  | { readonly kind: "direct" }
  | { readonly kind: "stored"; readonly standing: StoredStanding; readonly contentMatches?: boolean }
  | { readonly kind: "standing"; readonly standing: StoredStanding; readonly current: boolean; readonly contentMatches: boolean };

export const approvalsFromRecords = (
  approvalForAction: (
    tx: Transaction, tenantId: string, actionId: string, now: Date, content?: { messageId: string; contentDigest: string },
  ) => Promise<ApprovalRecordCheck | null>,
  clock: { now(): Date },
): DeliveryApprovals => ({
  async check(tx, input) {
    const found = await approvalForAction(tx, input.tenantId, input.actionId, new Date(clock.now().getTime()),
      { messageId: input.messageId, contentDigest: input.contentDigest });
    if (!found) return "missing";
    if (found.kind === "direct") return "approved";
    if (found.standing === "pending") return "missing";
    if (found.kind === "standing")
      return found.standing !== "approved" || !found.current ? "revoked" : found.contentMatches ? "approved" : "missing";
    return found.standing === "approved" ? (found.contentMatches === false ? "missing" : "approved") : "revoked";
  },
});
