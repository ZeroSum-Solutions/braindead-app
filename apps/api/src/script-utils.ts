import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { Pool, QueryResultRow } from "pg";
import type { Transaction } from "@zs/db";
import { assertHostedDatabaseUrl, describeError, describeHosted, sameJson, type HostedDatabaseTarget } from "./hosted.js";
import { assertServiceKey } from "./supabase-auth-admin.js";

export const PG_ARCHIVE_MAGIC = "PGDMP";
type Queryable = Pick<Pool | Transaction, "query">;
export const qRows = async <T extends QueryResultRow>(db: Queryable, sql: string, p: unknown[] = []): Promise<T[]> =>
  (await db.query<T>(sql, p)).rows;
export const qOne = async <T extends QueryResultRow>(db: Queryable, sql: string, p: unknown[] = []): Promise<T | undefined> =>
  (await qRows<T>(db, sql, p))[0];
export const readTenantName = (tx: Transaction, tenantId: string) =>
  qOne<{ name: string }>(tx, "SELECT name FROM tenants WHERE tenant_id=$1", [tenantId]);
export const readProfileZone = async (tx: Transaction, tenantId: string) => {
  const row = await qOne<{ time_zone: string | null }>(tx, "SELECT time_zone FROM business_profiles WHERE tenant_id=$1", [tenantId]);
  return row?.time_zone ?? null;
};
export const readMemberRow = <R extends string = string>(tx: Transaction, tenantId: string, email: string) =>
  qOne<{ id: string; user_id: string | null; role: R }>(
    tx, "SELECT id, user_id, role::text AS role FROM tenant_members WHERE tenant_id=$1 AND email=$2", [tenantId, email]);
export const refuseAll = (fail: (reason: string) => never, checks: readonly (readonly [boolean, string])[]) => {
  for (const [bad, msg] of checks) if (bad) fail(msg);
};
export const sameLedger = (a: readonly { name: string; checksum: string }[], b: readonly { name: string; checksum: string }[]) => {
  const key = (rows: readonly { name: string; checksum: string }[]) => rows.map(({ name, checksum }) => [name, checksum]).sort();
  return sameJson(key(a), key(b));
};
export const assertPgArchive = (bytes: Buffer, fail: (reason: string) => never, msg: string) => {
  if (bytes.subarray(0, 5).toString("latin1") !== PG_ARCHIVE_MAGIC) fail(msg);
};

export class DryRunRollback<T> extends Error {
  constructor(readonly summary: T) { super("dry run rolled back"); }
}
export const runDryRollback = async <T>(work: () => Promise<T>): Promise<T> => {
  try { return await work(); }
  catch (error) { if (error instanceof DryRunRollback) return error.summary as T; throw error; }
};

export async function withSavepoint<T, E>(
  tx: Transaction, name: string, run: () => Promise<T>, onError: (error: unknown) => E,
): Promise<T | E> {
  await tx.query(`SAVEPOINT ${name}`);
  try { const out = await run(); await tx.query(`RELEASE SAVEPOINT ${name}`); return out; }
  catch (error) { await tx.query(`ROLLBACK TO SAVEPOINT ${name}`); return onError(error); }
}

export const HOSTED_MODE_OPTIONS = {
  "dry-run": { type: "boolean", default: false }, apply: { type: "boolean", default: false },
  backup: { type: "string" }, receipt: { type: "string" },
} as const;
/** PL-24: date-only ends at 23:59:59.999Z; rejects rolled-over calendar dates like 2027-02-30. */
export function parseEndFlag(flag: string, value: string, refuse: (reason: string) => never): Date {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value);
  if (!dateOnly && !instant) refuse(`${flag} must be a date (2027-01-31) or an instant with its offset (2027-01-31T17:00:00Z)`);
  const day = value.slice(0, 10), midnight = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) refuse(`${flag} is not a real date`);
  const date = new Date(dateOnly ? `${value}T23:59:59.999Z` : value);
  return Number.isNaN(date.getTime()) ? refuse(`${flag} is not a real date`) : date;
}
export type ApplyMode = { mode: "dry-run" } | { mode: "apply"; receiptPath: string; backupPath: string };
export interface BaseHostedDeps {
  readonly service: Pool; readonly checkBackup: (path: string) => Promise<object>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}
export function parseHostedModeFlags(
  v: { "dry-run"?: boolean; apply?: boolean; backup?: string; receipt?: string },
): ApplyMode {
  if (v["dry-run"] === v.apply) throw new Error("Pass exactly one of --dry-run or --apply");
  if (v.apply && (!v.backup || !v.receipt)) throw new Error("--apply needs --backup <file> and --receipt <file>");
  if (v["dry-run"] && (v.backup || v.receipt)) throw new Error("--backup and --receipt go with --apply only");
  return v.apply ? { mode: "apply", receiptPath: resolve(v.receipt!), backupPath: resolve(v.backup!) } : { mode: "dry-run" };
}
export const parseHostedTarget = (env: Readonly<Record<string, string | undefined>>): HostedDatabaseTarget =>
  assertHostedDatabaseUrl(env.SERVICE_DATABASE_URL ?? "", { projectRef: env.ZS_TARGET_REF ?? "", role: "postgres" });
export const parseHostedAuth = (env: Readonly<Record<string, string | undefined>>) => {
  const target = parseHostedTarget(env);
  return { target, serviceKey: assertServiceKey(env.SUPABASE_SERVICE_ROLE_KEY, target.projectRef) };
};
export const hostedAuthAdminUrl = (target: HostedDatabaseTarget) => `https://${target.projectRef}.supabase.co/auth/v1/admin`;
export const hostedAuthTarget = (target: HostedDatabaseTarget) => ({ ...describeHosted(target), authAdmin: hostedAuthAdminUrl(target) });
export const parseCliOptions = <T extends ParseArgsOptionsConfig>(argv: readonly string[], options: T) => {
  try { return parseArgs({ args: argv[0] === "--" ? argv.slice(1) : [...argv], options }); } catch { return null; }
};

export type FlowPhase = "dry-run" | "backup-check" | "apply" | "verify";

/** Reserves receipt ("wx") before DB work, runs body, finalizes committed/result, and always writes or logs receipt. */
export async function runWithReceipt<TPhase extends string, TResult>(opts: {
  readonly receiptPath?: string | undefined; readonly backupPath?: string | undefined;
  readonly checkBackup?: ((path: string) => Promise<object>) | undefined;
  readonly initial: Record<string, unknown>; readonly initialPhase: TPhase;
  readonly clock: { now(): Date }; readonly logError: (line: string) => void;
  readonly run: (ctx: { receipt: Record<string, unknown>; setPhase: (next: TPhase) => void }) => Promise<TResult>;
  readonly finalize: (ctx: {
    receipt: Record<string, unknown>; phase: TPhase; failure: unknown; result: TResult | undefined;
  }) => Promise<{ committed: boolean | "unknown"; result: string; phase?: TPhase; failure?: unknown }>;
  readonly onDone: (result: TResult, receipt: Record<string, unknown>) => void;
}): Promise<TResult> {
  if (opts.backupPath !== undefined && !opts.checkBackup) throw new Error("A backup path needs a checkBackup dependency");
  const file = opts.receiptPath === undefined ? null : await open(opts.receiptPath, "wx");
  const receipt: Record<string, unknown> = { ...opts.initial };
  let phase = opts.initialPhase, failure: unknown, result: TResult | undefined;
  try { result = await opts.run({ receipt, setPhase: (next) => { phase = next; } }); } catch (e) { failure = e; }
  const done = await opts.finalize({ receipt, phase, failure, result });
  phase = done.phase ?? phase; failure = done.failure ?? failure;
  receipt.committed = done.committed; receipt.result = done.result;
  if (failure) { receipt.failedPhase = phase; receipt.error = describeError(failure); }
  receipt.finishedAt = opts.clock.now().toISOString();
  if (file) {
    try { await file.writeFile(JSON.stringify(receipt, null, 2) + "\n"); }
    catch (e) { opts.logError(JSON.stringify({ receiptWriteFailed: describeError(e), receipt }, null, 2)); failure ??= e; }
    finally { await file.close().catch(() => undefined); }
  }
  if (failure) throw failure;
  opts.onDone(result!, receipt);
  return result!;
}

export async function runManagedFlow<TResult extends object>(
  mode: { mode: "dry-run" } | { mode: "apply"; receiptPath?: string; backupPath?: string },
  opts: {
    readonly target: Record<string, string>; readonly initial: Record<string, unknown>; readonly dryRunResult: string;
    readonly checkBackup?: ((path: string) => Promise<object>) | undefined;
    readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
    readonly execute: (dryRun: boolean) => Promise<TResult>;
    readonly verify: (applied: TResult, receipt: Record<string, unknown>) => Promise<void>;
    readonly finalize: (ctx: {
      receipt: Record<string, unknown>; phase: FlowPhase; failure: unknown;
      plan: TResult | undefined; result: TResult | undefined;
    }) => Promise<{ committed: boolean | "unknown"; result: string }>;
    readonly onDone?: (applied: TResult, receipt: Record<string, unknown>) => void;
  },
): Promise<TResult> {
  const startedAt = opts.clock.now().toISOString();
  if (mode.mode === "dry-run") {
    const plan = await opts.execute(true);
    opts.log(JSON.stringify({ mode: "dry-run", startedAt, target: opts.target, plan, result: opts.dryRunResult }, null, 2));
    return plan;
  }
  let plan: TResult | undefined, applied: TResult | undefined;
  return runWithReceipt<FlowPhase, TResult>({
    receiptPath: mode.receiptPath, backupPath: mode.backupPath, checkBackup: opts.checkBackup,
    initial: { mode: "apply", startedAt, target: opts.target, ...opts.initial },
    initialPhase: "dry-run", clock: opts.clock, logError: opts.logError,
    run: async ({ receipt, setPhase }) => {
      plan = await opts.execute(true); receipt.plan = plan;
      if (mode.backupPath !== undefined) {
        setPhase("backup-check");
        receipt.backup = { file: mode.backupPath, ...(await opts.checkBackup!(mode.backupPath)) };
      }
      setPhase("apply"); applied = await opts.execute(false); receipt.applied = applied;
      setPhase("verify"); await opts.verify(applied, receipt); return applied;
    },
    finalize: (ctx) => opts.finalize({ ...ctx, plan, result: ctx.result ?? applied }),
    onDone: opts.onDone ?? ((applied, receipt) => opts.log(JSON.stringify({
      result: receipt.result, ...applied, ...(mode.receiptPath ? { receipt: mode.receiptPath } : {}),
    }, null, 2))),
  });
}

export async function verifyClaim(
  userId: string | null, tenantId: string, readClaim: (id: string) => Promise<string | null>,
  receipt: Record<string, unknown>, message: string,
) {
  if (userId === null) return;
  const claim = await readClaim(userId);
  receipt.tenantClaimAfter = claim;
  if (claim !== tenantId) throw new Error(message);
}
