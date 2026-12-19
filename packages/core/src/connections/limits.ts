// Connections C-4, C-5, C-12: API-side rate-limit rules (worker org budget lives in worker.ts).
import { DAY, HOUR, MINUTE } from "./shared.js";

export interface ConnectionRateRule { readonly limit: number; readonly windowMs: number }
export interface ConnectionCharge { readonly key: string; readonly rule: ConnectionRateRule }
export type ConnectionTake = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };
export interface ConnectionTakeOptions { readonly signal?: AbortSignal; readonly remainingMs?: () => number }
export interface ConnectionReceipt { readonly id: string }
export type ConnectionTakeReceipt =
  | { readonly ok: true; readonly receipt: ConnectionReceipt }
  | { readonly ok: false; readonly retryAfterSeconds: number };
/** C-4: connect refund outcome (never a receipt ID, address, or provider text). */
export interface ConnectionsQuotaReport {
  readonly kind: "connect_refund"; readonly tenantId: string;
  readonly outcome: "refunded" | "no_receipt" | "capped" | "nothing_to_give" | "failed" | "commit_unknown";
}
export interface ConnectionLimiter {
  take(charges: readonly ConnectionCharge[], options?: ConnectionTakeOptions): Promise<ConnectionTake>;
  takeWithReceipt?(charges: readonly ConnectionCharge[], options?: ConnectionTakeOptions): Promise<ConnectionTakeReceipt>;
  refund?(receipt: ConnectionReceipt, options?: ConnectionTakeOptions): Promise<number>;
}

export const CONNECTION_LIMITS = Object.freeze({
  connect: { limit: 10, windowMs: HOUR },
  connectRefund: { limit: 3, windowMs: HOUR }, // C-4: caps refunds for pre-provider refusals.
  callback: { limit: 30, windowMs: HOUR },
  callbackStatus: { limit: 120, windowMs: HOUR },
  callbackStatusAttempt: { limit: 5, windowMs: HOUR },
  runMinute: { limit: 60, windowMs: MINUTE },
  runDay: { limit: 2000, windowMs: DAY },
});

const ch = (key: string, rule: ConnectionRateRule): ConnectionCharge => ({ key, rule });
export const connectCharges = (tenantId: string) => [ch(`conn-connect:${tenantId}`, CONNECTION_LIMITS.connect)];
export const connectRefundCharges = (tenantId: string) => [ch(`conn-connect-refund:${tenantId}`, CONNECTION_LIMITS.connectRefund)];
export const callbackCharges = (tenantId: string) => [ch(`conn-callback:${tenantId}`, CONNECTION_LIMITS.callback)];
export const runCharges = (tenantId: string) => [
  ch(`conn-minute:${tenantId}`, CONNECTION_LIMITS.runMinute), ch(`conn-day:${tenantId}`, CONNECTION_LIMITS.runDay),
];
/** C-5, C-12: status calls read Composio, so they also spend both run buckets. */
export const callbackStatusCharges = (tenantId: string, attemptId: string) => [
  ch(`conn-status:${tenantId}`, CONNECTION_LIMITS.callbackStatus),
  ch(`conn-status-attempt:${attemptId}`, CONNECTION_LIMITS.callbackStatusAttempt), ...runCharges(tenantId),
];
