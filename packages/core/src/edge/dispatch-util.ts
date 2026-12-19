// Shared leaf helpers for session factories (type-only import from ./session avoids cycles).
import { NotFound, TenantDenied, ValidationFailed, type JsonValue } from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import { derivedId } from "./ids.js";
import type { Authorize, Principal } from "./session.js";

export const only = (...actionTypes: string[]): Authorize => async (_tx, b) => {
  if (!actionTypes.includes(b.actionType)) throw new TenantDenied();
};
/** JSON round-trip so omitted optional keys are absent, never `undefined`. */
export const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
/** Derive target + approval IDs from key; `approval` target uses `approval-record` (A-7). */
export const keyedEnvelope = <Type extends string>(tenantId: string, idempotencyKey: string, type: Type, targetId?: string) => {
  const id = targetId ?? derivedId(tenantId, idempotencyKey, type === "approval" ? "approval-record" : type);
  return {
    id, target: { tenantId, type, id }, idempotencyKey,
    approvalReference: { tenantId, id: derivedId(tenantId, idempotencyKey, "approval") },
  };
};
export const directCommand = <A extends string, T extends string, P extends JsonValue = JsonValue>(
  tenantId: string, idempotencyKey: string, actionType: A, type: T, targetId: string, payload: P,
) => { const { id: _id, ...env } = keyedEnvelope(tenantId, idempotencyKey, type, targetId); return { actionType, ...env, payload }; };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOf = (v: string) => {
  if (!UUID_RE.test(v)) throw new ValidationFailed("Invalid UUID");
  return v.toLowerCase();
};
export const parsePrincipal = (p: Principal) => ({ tenantId: uuidOf(p.tenantId), actorId: uuidOf(p.actorId) });
export const mustFind = <T>(v: T | null | undefined, msg?: string): T => {
  if (v === null || v === undefined) throw new NotFound(msg);
  return v;
};
export const assertMaxCandidates = (n: number) => {
  if (!Number.isInteger(n) || n < 1 || n > 1000)
    throw new ValidationFailed("maxCandidatesPerRun must be an integer from 1 to 1000");
};
export const timeBudget = (timeLeft: (() => number) | undefined, capMs: number, marginMs: number) =>
  Math.min(capMs, (timeLeft?.() ?? Infinity) - marginMs);
/** Resolve `work` within `ms`, else `fallback`; swallows late rejections after timeout. */
export function withinBudget<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) return Promise.resolve(fallback);
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([work, expired]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}
export const loadDelivery = (
  db: ScopedDatabase, tenantId: string, deliveryId: string, channel: "email" | "sms", provider: string,
) => db.tenant(tenantId, async (tx) => (await tx.query<{ recipient_address: string | null; provider_message_id: string | null }>(
  `SELECT recipient_address,provider_message_id FROM message_deliveries
    WHERE tenant_id=$1 AND id=$2 AND channel=$3 AND provider=$4`, [tenantId, deliveryId, channel, provider])).rows[0] ?? null);
