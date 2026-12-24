// Zero-cycle leaf primitives shared across core domains and workers (no domain or edge imports).
import type { Transaction } from "@zs/db";

export const asObj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
export const safeReport = <T>(fn: ((e: T) => void) | undefined, e: T): void => {
  try { fn?.(e); } catch { /* reporter failures never break callers */ }
};
export const qAll = async <T extends object>(tx: Transaction, sql: string, p: readonly unknown[] = []): Promise<T[]> =>
  (await tx.query<T>(sql, [...p])).rows;
export const qFirst = async <T extends object>(tx: Transaction, sql: string, p: readonly unknown[] = []): Promise<T | undefined> =>
  (await tx.query<T>(sql, [...p])).rows[0];
/** A locked read of one row. An erasure may have replaced the row while we waited for it (connections.md C-34): only a new statement sees the new one. */
export const readLocked = async <T>(read: () => Promise<T | undefined>): Promise<T | undefined> => (await read()) ?? read();
export const qHit = async (tx: Transaction, sql: string, p: readonly unknown[] = []): Promise<boolean> =>
  ((await tx.query(sql, [...p])).rowCount ?? 0) > 0;
export const pgErrCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
export const pgErrConstraint = (e: unknown): string | undefined => {
  const c = typeof e === "object" && e !== null && "constraint" in e ? (e as { constraint: unknown }).constraint : undefined;
  return typeof c === "string" ? c : undefined;
};
export const tryJson = (raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false }; }
};
export function trimEndChar(s: string, ch = "/"): string {
  const code = ch.charCodeAt(0);
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === code) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}
export async function readBoundedText(
  res: Response, maxBytes: number, checkDeclared = true,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "too_large" }> {
  if (checkDeclared) {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "too_large" };
    }
  }
  if (!res.body) return { ok: true, text: "" };
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally { reader.releaseLock(); }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}
export async function readLimitedText(res: Response, limitBytes = 64 * 1024): Promise<string | null> {
  const out = await readBoundedText(res, limitBytes, false);
  return out.ok ? out.text : null;
}
export async function readLimitedJson(res: Response, limitBytes = 64 * 1024): Promise<unknown> {
  const text = await readLimitedText(res, limitBytes);
  if (!text) return null;
  const parsed = tryJson(text);
  return parsed.ok ? parsed.value : null;
}
