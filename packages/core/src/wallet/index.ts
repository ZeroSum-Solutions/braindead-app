// M3d prepaid wallet (delivery.md D-4, D-5, D-8, D-11; stripe.md S-6). Service-role tx only;
// lock order: job row (reservation only) -> reservation row -> wallet row (credit locks wallet only).
import { Conflict, ValidationFailed, walletJobKindSchema, type WalletJobKind, type WalletSummary } from "@zs/contracts";
import type { Transaction } from "@zs/db";

const one = async <T extends object>(tx: Transaction, sql: string, p: unknown[]) => (await tx.query<T>(sql, p)).rows[0];
export const minorUnits = (value: string | number): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n)) throw new ValidationFailed("Amount is outside the safe integer range");
  return n;
};
const positiveAmount = (n: number) => {
  if (!Number.isSafeInteger(n) || n <= 0) throw new ValidationFailed("Amount must be a positive whole number of minor units");
  return n;
};

export const getWallet = async (tx: Transaction, tenantId: string, currency = "usd"): Promise<WalletSummary> => {
  const r = await one<{ currency: string; balance: string; reserved: string }>(
    tx, "SELECT currency, balance, reserved FROM wallets WHERE tenant_id=$1", [tenantId]);
  if (!r) return { currency, balance: 0, reserved: 0, available: 0 };
  const [balance, reserved] = [minorUnits(r.balance), minorUnits(r.reserved)];
  return { currency: r.currency, balance, reserved, available: balance - reserved };
};

interface LedgerRow {
  tenantId: string; id: string; kind: string; amount: number; key: string; now: Date;
  reservationId?: string; note?: string | null | undefined;
}
const insertLedger = (tx: Transaction, r: LedgerRow, conflict = " ON CONFLICT (tenant_id, idempotency_key) DO NOTHING") => tx.query(
  `INSERT INTO wallet_ledger (tenant_id, id, kind, amount, reservation_id, idempotency_key, note, created_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8)${conflict}`,
  [r.tenantId, r.id, r.kind, r.amount, r.reservationId ?? null, r.key, r.note ?? null, r.now]);
const shiftWallet = (tx: Transaction, tenantId: string, dBal: number, dRes: number, dOwed: number, now: Date) => tx.query(
  "UPDATE wallets SET balance=balance+$2, reserved=reserved+$3, owed=owed+$4, updated_at=$5 WHERE tenant_id=$1",
  [tenantId, dBal, dRes, dOwed, now]);
async function lockWallet(tx: Transaction, tenantId: string, now: Date, currency?: string) {
  await tx.query(currency
    ? "INSERT INTO wallets (tenant_id, currency, updated_at) VALUES ($1,$2,$3) ON CONFLICT (tenant_id) DO NOTHING"
    : "INSERT INTO wallets (tenant_id, updated_at) VALUES ($1,$2) ON CONFLICT (tenant_id) DO NOTHING",
  currency ? [tenantId, currency, now] : [tenantId, now]);
  return (await one<{ currency: string; balance: string; reserved: string; owed: string }>(
    tx, "SELECT currency, balance, reserved, owed FROM wallets WHERE tenant_id=$1 FOR UPDATE", [tenantId]))!;
}

export interface CreditInput {
  readonly tenantId: string; readonly ledgerId: string; readonly amount: number;
  readonly idempotencyKey: string; readonly note?: string; readonly currency?: string; readonly now: Date;
}
/** Creates wallet on first use; same key+amount replays, same key+different amount conflicts. */
export async function creditWallet(tx: Transaction, i: CreditInput): Promise<{ applied: boolean; wallet: WalletSummary }> {
  const [amount, currency] = [positiveAmount(i.amount), i.currency ?? "usd"];
  if ((await lockWallet(tx, i.tenantId, i.now, currency)).currency !== currency)
    throw new Conflict("The wallet holds another currency", { reason: "currency_mismatch" });
  const ins = await insertLedger(tx, {
    tenantId: i.tenantId, id: i.ledgerId, kind: "credit", amount, key: i.idempotencyKey, note: i.note, now: i.now,
  });
  if (ins.rowCount === 0) {
    const s = (await one<{ kind: string; amount: string }>(
      tx, "SELECT kind, amount FROM wallet_ledger WHERE tenant_id=$1 AND idempotency_key=$2", [i.tenantId, i.idempotencyKey]))!;
    if (s.kind !== "credit" || minorUnits(s.amount) !== amount)
      throw new Conflict("The credit key was used with another amount", { reason: "idempotency_conflict" });
    return { applied: false, wallet: await getWallet(tx, i.tenantId) };
  }
  await shiftWallet(tx, i.tenantId, amount, 0, 0, i.now);
  return { applied: true, wallet: await getWallet(tx, i.tenantId) };
}

export interface Reservation { readonly id: string; readonly amount: number }
export type JobLock = (tx: Transaction, tenantId: string, jobId: string) => Promise<boolean>;
export type JobRegistry = Readonly<Partial<Record<WalletJobKind, JobLock>>>;
export function jobRowLock(table: string): JobLock {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) throw new ValidationFailed("Invalid job table name");
  const sql = `SELECT 1 FROM public.${table} WHERE tenant_id=$1 AND id=$2 FOR UPDATE`;
  return async (tx, tenantId, jobId) => (await tx.query(sql, [tenantId, jobId])).rowCount === 1;
}
export const DEFAULT_JOB_REGISTRY: JobRegistry = Object.freeze({
  message_delivery: jobRowLock("message_deliveries"), browser_run: jobRowLock("browser_runs"),
  image_job: jobRowLock("image_variants"), enrichment: jobRowLock("enrichment_requests"),
});
export interface ReserveForJobInput {
  readonly tenantId: string; readonly jobKind: WalletJobKind; readonly jobId: string;
  readonly reservationId: string; readonly amount: number; readonly currency: string; readonly now: Date;
}

/** D-5, D-11: holds `amount` for one priced job, or null if unfunded, wrong currency, or owed > 0 (S-6). */
export async function reserveForJob(
  tx: Transaction, i: ReserveForJobInput, registry: JobRegistry = DEFAULT_JOB_REGISTRY,
): Promise<Reservation | null> {
  const kind = walletJobKindSchema.safeParse(i.jobKind);
  if (!kind.success) throw new ValidationFailed("Unknown wallet job kind");
  const [jobKind, amount] = [kind.data, positiveAmount(i.amount)];
  const lockJob = registry[jobKind];
  if (!lockJob) throw new Conflict("No job table is registered for this wallet job kind", { reason: "job_kind_unavailable", jobKind });
  if (!(await lockJob(tx, i.tenantId, i.jobId)))
    throw new Conflict("The job does not exist for this tenant", { reason: "job_not_found", jobKind });
  const r = await tx.query(
    "UPDATE wallets SET reserved=reserved+$2, updated_at=$3 WHERE tenant_id=$1 AND balance-reserved >= $2 AND currency=$4 AND owed=0",
    [i.tenantId, amount, i.now, i.currency]);
  if (r.rowCount !== 1) return null;
  await tx.query(
    `INSERT INTO wallet_reservations (tenant_id, id, job_kind, job_id, delivery_id, amount, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'held',$7)`,
    [i.tenantId, i.reservationId, jobKind, i.jobId, jobKind === "message_delivery" ? i.jobId : null, amount, i.now]);
  return { id: i.reservationId, amount };
}
export const reserveFunds = (tx: Transaction, i: {
  readonly tenantId: string; readonly deliveryId: string; readonly reservationId: string;
  readonly amount: number; readonly currency?: string; readonly now: Date;
}) => reserveForJob(tx, {
  tenantId: i.tenantId, jobKind: "message_delivery", jobId: i.deliveryId,
  reservationId: i.reservationId, amount: i.amount, currency: i.currency ?? "usd", now: i.now,
});
export const heldReservationForJob = async (
  tx: Transaction, tenantId: string, jobKind: WalletJobKind, jobId: string,
): Promise<Reservation | null> => {
  const r = await one<{ id: string; amount: string }>(tx,
    "SELECT id, amount FROM wallet_reservations WHERE tenant_id=$1 AND job_kind=$2 AND job_id=$3 AND status='held' FOR UPDATE",
    [tenantId, jobKind, jobId]);
  return r ? { id: r.id, amount: minorUnits(r.amount) } : null;
};
export const heldReservation = (tx: Transaction, tenantId: string, deliveryId: string) =>
  heldReservationForJob(tx, tenantId, "message_delivery", deliveryId);

/** D-8, D-11: settles a held reservation once; zero-cost jobs release instead (ledger forbids 0). */
export async function captureReservation(tx: Transaction, i: {
  readonly tenantId: string; readonly reservationId: string; readonly ledgerId: string; readonly amount?: number; readonly now: Date;
}): Promise<"captured" | "already_settled"> {
  const requested = i.amount === undefined ? undefined : positiveAmount(i.amount);
  const row = await one<{ amount: string }>(tx,
    "SELECT amount FROM wallet_reservations WHERE tenant_id=$1 AND id=$2 AND status='held' FOR UPDATE", [i.tenantId, i.reservationId]);
  if (!row) return "already_settled";
  const [held, captured] = [minorUnits(row.amount), requested ?? minorUnits(row.amount)];
  if (captured > held) throw new Conflict("A capture cannot exceed the held amount",
    { reason: "capture_exceeds_hold", held, requested: captured });
  await tx.query("UPDATE wallet_reservations SET status='captured', settled_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='held'",
    [i.tenantId, i.reservationId, i.now]);
  await shiftWallet(tx, i.tenantId, -captured, -held, 0, i.now);
  // Strict INSERT (no ON CONFLICT DO NOTHING) so racing double-captures fail loudly.
  await insertLedger(tx, {
    tenantId: i.tenantId, id: i.ledgerId, kind: "capture", amount: -captured,
    reservationId: i.reservationId, key: `capture:${i.reservationId}`, now: i.now,
  }, "");
  return "captured";
}
export async function releaseReservation(tx: Transaction, i: {
  readonly tenantId: string; readonly reservationId: string; readonly now: Date;
}): Promise<"released" | "already_settled"> {
  const row = await one<{ amount: string }>(tx,
    "UPDATE wallet_reservations SET status='released', settled_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='held' RETURNING amount",
    [i.tenantId, i.reservationId, i.now]);
  if (!row) return "already_settled";
  await shiftWallet(tx, i.tenantId, 0, -minorUnits(row.amount), 0, i.now);
  return "released";
}

export const STALE_HOLD_MS = 24 * 60 * 60 * 1000;
export interface StaleHold {
  readonly code: "stale_hold"; readonly tenantId: string; readonly jobKind: WalletJobKind;
  readonly jobId: string; readonly reservationId: string; readonly amount: number; readonly heldSince: Date;
}
/** D-11: read-only sweep of holds older than 24h (service role), oldest first, cursor-paginated via `after`. */
export async function findStaleHolds(
  tx: Transaction, i: { readonly now: Date; readonly limit?: number; readonly after?: StaleHold },
): Promise<StaleHold[]> {
  const limit = i.limit ?? 1000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000)
    throw new ValidationFailed("Limit must be between 1 and 10000");
  const a = i.after;
  const rows = (await tx.query<{
    tenant_id: string; job_kind: WalletJobKind; job_id: string; id: string; amount: string; created_at: Date;
  }>(
    `SELECT tenant_id, job_kind, job_id, id, amount, created_at FROM wallet_reservations
      WHERE status='held' AND created_at < $1
        AND ($3::timestamptz IS NULL OR (created_at, tenant_id, id) > ($3, $4::uuid, $5::uuid))
      ORDER BY created_at, tenant_id, id LIMIT $2`,
    [new Date(i.now.getTime() - STALE_HOLD_MS), limit, a?.heldSince ?? null, a?.tenantId ?? null, a?.reservationId ?? null])).rows;
  return rows.map((r) => ({
    code: "stale_hold", tenantId: r.tenant_id, jobKind: r.job_kind, jobId: r.job_id,
    reservationId: r.id, amount: minorUnits(r.amount), heldSince: r.created_at,
  }));
}

/** S-6: debits available funds with one `adjustment` row; remainder is added to `owed` so holds stay covered. */
export async function debitWallet(tx: Transaction, i: {
  readonly tenantId: string; readonly ledgerId: string; readonly amount: number;
  readonly idempotencyKey: string; readonly note?: string; readonly now: Date;
}): Promise<{ applied: number; owed: number }> {
  const amount = positiveAmount(i.amount);
  const w = await lockWallet(tx, i.tenantId, i.now);
  const applied = Math.max(0, Math.min(amount, minorUnits(w.balance) - minorUnits(w.reserved)));
  if (applied > 0) await insertLedger(tx, {
    tenantId: i.tenantId, id: i.ledgerId, kind: "adjustment", amount: -applied,
    key: i.idempotencyKey, note: i.note, now: i.now,
  });
  await shiftWallet(tx, i.tenantId, -applied, 0, amount - applied, i.now);
  return { applied, owed: amount - applied };
}
/** S-6: repays `owed` from available balance with one `adjustment` row. */
export async function repayOwed(
  tx: Transaction, i: { readonly tenantId: string; readonly ledgerId: string; readonly now: Date },
): Promise<number> {
  const w = await one<{ balance: string; reserved: string; owed: string }>(
    tx, "SELECT balance, reserved, owed FROM wallets WHERE tenant_id=$1 FOR UPDATE", [i.tenantId]);
  const repay = w ? Math.min(minorUnits(w.owed), minorUnits(w.balance) - minorUnits(w.reserved)) : 0;
  if (repay <= 0) return 0;
  await insertLedger(tx, {
    tenantId: i.tenantId, id: i.ledgerId, kind: "adjustment", amount: -repay,
    key: `repay:${i.ledgerId}`, note: "repay owed", now: i.now,
  });
  await shiftWallet(tx, i.tenantId, -repay, 0, -repay, i.now);
  return repay;
}
