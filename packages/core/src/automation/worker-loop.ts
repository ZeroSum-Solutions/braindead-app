// Pure leaf helpers for workers, handlers and leases across W1-08 (no edge/session runtime import, cycle-free).
import { Conflict, TenantDenied, ValidationFailed, uuidSchema, type ActionCommand, type JsonValue, type Target } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { readClock } from "../booking/slots.js";
import { iso, pgCode, pgConstraint, tenantVisible } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";

export type HandlerInput = Parameters<ActionHandler["handle"]>[0];
export type HandlerOutput = Awaited<ReturnType<ActionHandler["handle"]>>;
export const clockNow = (clock: { now(): Date }) => new Date(readClock(clock));
export const optIso = (v: Date | null) => (v ? iso(v) : null);
export const one = async <T extends object>(tx: Transaction, sql: string, p?: unknown[]) =>
  (await tx.query<T>(sql, p)).rows[0] ?? null;
export const many = async <T extends object>(tx: Transaction, sql: string, p?: unknown[]) =>
  (await tx.query<T>(sql, p)).rows;
export const countOf = async (tx: Transaction, sql: string, p?: unknown[]) =>
  Number((await tx.query<{ count: string }>(sql, p)).rows[0]!.count);
export const errorText = (err: unknown, fallback: string, max = 200) => {
  const raw = typeof err === "string" ? err : err instanceof Error ? err.message : fallback;
  return (raw.replaceAll("\u0000", "").trim() || fallback).slice(0, max);
};
export const safeReport = <T>(fn: ((e: T) => void) | undefined, e: T) => {
  try { fn?.(e); } catch { /* a reporter never stops the worker */ }
};
export async function withTimeout<T>(ms: number, work: (s: AbortSignal) => Promise<T>, onTimeout: () => T | Promise<T>): Promise<T> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<T>((res, rej) => {
    timer = setTimeout(() => { ac.abort(); Promise.resolve().then(onTimeout).then(res, rej); }, ms);
  });
  try { return await Promise.race([Promise.resolve().then(() => work(ac.signal)), expired]); }
  finally { clearTimeout(timer); }
}
export async function drainClaims<T>(
  limit: number, take: (skip: readonly string[]) => Promise<{ readonly id: string; readonly item: T } | null>,
  handle: (id: string, item: T) => Promise<void>, onError?: (id: string, item: T, err: unknown) => Promise<void> | void,
): Promise<number> {
  const skip: string[] = [];
  let n = 0;
  for (; n < limit; n += 1) {
    const next = await take(skip);
    if (!next) break;
    skip.push(next.id);
    try { await handle(next.id, next.item); }
    catch (err) { if (onError) await onError(next.id, next.item, err); else throw err; }
  }
  return n;
}
export const actionCommand = (
  tenantId: string, actionType: string, type: string, id: string, idempotencyKey: string, payload: JsonValue,
): ActionCommand => ({
  actionType, target: { tenantId, type, id },
  approvalReference: { tenantId, id: derivedId(tenantId, idempotencyKey, "approval") }, idempotencyKey, payload,
}) as ActionCommand;
export const requirePlatform = (db: { platform?: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T> }, label: string) => {
  if (!db.platform) throw new Error(`The ${label} needs the platform transaction`);
  return db.platform;
};
export async function findLeaseRow<T extends object>(
  deps: { db: { platform?: <R>(work: (tx: Transaction) => Promise<R>) => Promise<R> } },
  label: string, table: string, cols: string, jobId: string, token: string,
) {
  const id = uuidSchema.safeParse(jobId), tok = uuidSchema.safeParse(token);
  if (!id.success || !tok.success) return null;
  const row = await requirePlatform(deps.db, label)((tx) =>
    one<T>(tx, `SELECT ${cols} FROM ${table} WHERE id=$1 AND lease_token=$2`, [id.data, tok.data]));
  return row ? { id: id.data, row } : null;
}
export const idInUseError = (constraint: string, message: string) => (err: unknown) =>
  pgCode(err) === "23505" && pgConstraint(err) === constraint ? new Conflict(message, { reason: "id_in_use" }) : undefined;
export const insertUnique = async (tx: Transaction, sql: string, p: unknown[]) => {
  try { await tx.query(sql, p); } catch (err) {
    if (pgCode(err) === "23505") throw new Conflict("The job ID is already in use", { reason: "id_in_use" });
    throw err;
  }
};
export const leaseLost = () => new Conflict("The lease is no longer held", { reason: "lease_lost" });
export const assertJobId = (targetId: string, jobId: string) => {
  if (targetId !== jobId) throw new ValidationFailed("The job ID does not match the request");
};
export const assertActorJob = (actual: string, expected: string, targetId: string, jobId: string) => {
  if (actual !== expected) throw new TenantDenied();
  assertJobId(targetId, jobId);
};
export const targetResolver = (type: string, opts: {
  message?: string; checkTenant?: boolean; exists?: (tx: Transaction, t: Target) => Promise<boolean>; requireNew?: boolean;
} = {}) => async (tx: Transaction, target: Target): Promise<Target | null> => {
  if (target.type !== type) throw new ValidationFailed(opts.message ?? `This action requires a ${type} target`);
  if (opts.checkTenant && !(await tenantVisible(tx, target.tenantId))) return null;
  if (opts.exists) {
    const present = await opts.exists(tx, target);
    if (opts.requireNew && present) throw new Conflict("The ID is already in use", { reason: "id_in_use" });
    if (!opts.requireNew && !present) return null;
  }
  return { tenantId: target.tenantId, type, id: target.id };
};
