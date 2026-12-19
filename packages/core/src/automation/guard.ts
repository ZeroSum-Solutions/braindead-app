// hub-access.md H-3: lock token row, read clock after lock, refuse missing/revoked/expired with W-9 401.
import { DatabaseUnavailable, type Transaction } from "@zs/db";
import { Unauthenticated } from "../edge/errors.js";
import { loadToken, tokenActive, type TokenRow } from "./records.js";
import { clockNow } from "./worker-loop.js";

export const INVALID_TOKEN = "Invalid or missing automation token";
const TRANSIENT = new Set(["55P03", "40P01", "40001", "57014"]);
const sqlState = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";

/** `share` for reads/whoami/get_proposal; `update` for proposals to avoid lock-upgrade deadlocks. */
export type TokenLock = "share" | "update";

export async function guardToken(
  tx: Transaction, clock: { now(): Date }, tenantId: string, tokenId: string, lock: TokenLock,
): Promise<{ readonly row: TokenRow; readonly now: Date }> {
  const row = await loadToken(tx, tenantId, tokenId, lock).catch((error: unknown) => {
    throw TRANSIENT.has(sqlState(error)) ? new DatabaseUnavailable("busy", { cause: error }) : error;
  });
  const now = clockNow(clock);
  if (!row || !tokenActive(row, now)) throw new Unauthenticated(INVALID_TOKEN);
  return { row, now };
}
