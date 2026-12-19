// Fixed-window rate limiter contract and in-memory implementation (public-intake.md P-10, connections.md C-4).
export interface RateLimit { readonly limit: number; readonly windowMs: number }
export interface RateLimits { readonly addressWrites: RateLimit; readonly addressReads: RateLimit; readonly tenantWrites: RateLimit }
export const DEFAULT_RATE_LIMITS: RateLimits = {
  addressWrites: { limit: 10, windowMs: 10 * 60_000 },
  addressReads: { limit: 300, windowMs: 10 * 60_000 },
  tenantWrites: { limit: 200, windowMs: 60 * 60_000 },
};
export interface Charge { readonly key: string; readonly rule: RateLimit }
export type TakeResult = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };
export interface TakeOptions { readonly signal?: AbortSignal; readonly remainingMs?: () => number }
export interface ChargeReceipt { readonly id: string }
export type TakeReceiptResult =
  | { readonly ok: true; readonly receipt: ChargeReceipt }
  | { readonly ok: false; readonly retryAfterSeconds: number };
export interface RateLimiter {
  take(charges: readonly Charge[], options?: TakeOptions): Promise<TakeResult>;
  takeWithReceipt?(charges: readonly Charge[], options?: TakeOptions): Promise<TakeReceiptResult>;
  refund?(receipt: ChargeReceipt, options?: TakeOptions): Promise<number>;
}
export const retryAfterSeconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const SWEEP_AT = 10_000;
export const MAX_MEMORY_RECEIPTS = 10_000;

export function createMemoryRateLimiter(clock: { now(): Date }): RateLimiter {
  const buckets = new Map<string, { windowStart: number; windowMs: number; count: number }>();
  const receipts = new Map<string, { expires: number; windows: { key: string; windowStart: number }[] }>();
  let earliest = Infinity, nextId = 0;
  const live = (b: { windowStart: number; windowMs: number } | undefined, now: number) =>
    b !== undefined && now - b.windowStart < b.windowMs;
  const take = (charges: readonly Charge[]): TakeResult => {
    const now = clock.now().getTime();
    if (buckets.size > SWEEP_AT) for (const [k, b] of buckets) if (!live(b, now)) buckets.delete(k);
    let wait = 0;
    for (const { key, rule } of charges) {
      const b = buckets.get(key);
      if (live(b, now) && b!.count >= rule.limit) wait = Math.max(wait, b!.windowStart + b!.windowMs - now);
    }
    if (wait > 0) return { ok: false, retryAfterSeconds: retryAfterSeconds(wait) };
    for (const { key, rule } of charges) {
      const b = buckets.get(key);
      if (live(b, now)) b!.count += 1;
      else buckets.set(key, { windowStart: now, windowMs: rule.windowMs, count: 1 });
    }
    return { ok: true };
  };
  return {
    async take(charges, opts) { opts?.signal?.throwIfAborted(); return take(charges); },
    async takeWithReceipt(charges, opts) {
      opts?.signal?.throwIfAborted();
      const res = take(charges);
      if (!res.ok) return res;
      const now = clock.now().getTime();
      if (now >= earliest) {
        earliest = Infinity;
        for (const [k, h] of receipts) if (h.expires <= now) receipts.delete(k); else earliest = Math.min(earliest, h.expires);
      }
      while (receipts.size >= MAX_MEMORY_RECEIPTS) receipts.delete(receipts.keys().next().value as string);
      const id = `memory-receipt-${nextId++}`;
      const windows = charges.map(({ key }) => ({ key, windowStart: buckets.get(key)!.windowStart }));
      const expires = Math.max(...charges.map(({ key }) => buckets.get(key)!.windowStart + buckets.get(key)!.windowMs));
      receipts.set(id, { expires, windows }); earliest = Math.min(earliest, expires);
      return { ok: true, receipt: { id } };
    },
    async refund(receipt, opts) {
      opts?.signal?.throwIfAborted();
      const held = receipts.get(receipt.id);
      if (!held) return 0;
      receipts.delete(receipt.id);
      const now = clock.now().getTime();
      let given = 0;
      for (const { key, windowStart } of held.windows) {
        const b = buckets.get(key);
        if (b && live(b, now) && b.windowStart === windowStart && b.count > 0) {
          b.count -= 1; given += 1; if (b.count === 0) buckets.delete(key);
        }
      }
      return given;
    },
  };
}
