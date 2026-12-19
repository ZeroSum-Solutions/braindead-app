// Shared Postgres rate limiter (public-intake.md P-10, connections.md C-4).
import { DatabaseUnavailable, type ScopedDatabase } from "@zs/db";
import { sha256Digest, TRANSIENT_SQLSTATES } from "./http.js";
import {
  retryAfterSeconds, type Charge, type ChargeReceipt, type RateLimiter, type TakeOptions, type TakeReceiptResult,
} from "./limiter.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bucketKey = (name: string) => sha256Digest(name).toString("hex");
const encodeCharges = (charges: readonly Charge[]) =>
  JSON.stringify(charges.map(({ key, rule }) => ({ key: bucketKey(key), limit: rule.limit, windowMs: rule.windowMs })));

function transient(error: unknown): DatabaseUnavailable | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  if (TRANSIENT_SQLSTATES.has(code) || code.startsWith("53")) return new DatabaseUnavailable("busy", { cause: error });
  if (code.startsWith("08") || code.startsWith("57P") || /^E[A-Z]+$/.test(code)
    || error.message.startsWith("Connection terminated") || error.message.endsWith("is not queryable"))
    return new DatabaseUnavailable("connect", { cause: error });
  return undefined;
}

export function createPostgresRateLimiter(db: ScopedDatabase, clock: { now(): Date }): RateLimiter {
  const query = <R>(
    sql: string, arg: string, pick: (row: Record<string, unknown> | undefined) => R, options: TakeOptions = {},
  ) => db.withoutTenant(
    async (tx) => pick((await tx.query<Record<string, unknown>>(sql, [clock.now().toISOString(), arg])).rows[0]),
    options,
  ).catch((error: unknown) => { throw transient(error) ?? error; });
  return {
    async take(charges, options) {
      const sql = "SELECT public.rate_limit_take($1, $2::jsonb) AS retry_ms";
      const retryAfterMs = await query(sql, encodeCharges(charges), (r) => Number(r!.retry_ms), options);
      return retryAfterMs > 0 ? { ok: false, retryAfterSeconds: retryAfterSeconds(retryAfterMs) } : { ok: true };
    },
    async takeWithReceipt(charges, options): Promise<TakeReceiptResult> {
      const sql = "SELECT public.rate_limit_receipt_take($1, $2::jsonb) AS answer";
      const answer = await query(sql, encodeCharges(charges), (r) => r?.answer, options);
      const { retryMs, receipt } = (answer ?? {}) as { retryMs?: unknown; receipt?: { id?: unknown } | null };
      if (typeof retryMs !== "number") throw new Error("rate_limit_receipt_take answered something unexpected");
      if (retryMs > 0) return { ok: false, retryAfterSeconds: retryAfterSeconds(retryMs) };
      if (typeof receipt?.id !== "string" || !UUID.test(receipt.id)) throw new Error("rate_limit_receipt_take answered no receipt");
      return { ok: true, receipt: { id: receipt.id } };
    },
    async refund(receipt: ChargeReceipt, options) {
      if (!UUID.test(receipt.id)) return 0;
      return query("SELECT public.rate_limit_refund($1, $2::uuid) AS given", receipt.id, (r) => Number(r?.given ?? 0), options);
    },
  };
}
