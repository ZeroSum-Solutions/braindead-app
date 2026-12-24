// What an operator does with tester codes (plans.md PL-29): make a batch, list, revoke, erase old emails. Service role only.
import { Conflict, ValidationFailed } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { DAY_MS, advisoryLock, has } from "./shared.js";

export const TESTER_BATCH_MAX = 50;
export const TESTER_CODE_MAX_DAYS = 90;
/** How long the address of a code nobody used is kept after the code expired. */
export const TESTER_EMAIL_KEPT_DAYS = 30;
export type TesterCodeState = "open" | "expired" | "redeemed" | "revoked";
export interface TesterCodeRow {
  readonly id: string; readonly batch: string; readonly state: TesterCodeState; readonly codeHash: string;
  /** Null once it was erased. */
  readonly email: string | null; readonly expiresAt: Date; readonly approvedBy: string; readonly createdBy: string;
}

/** Newest batch first. */
export async function listTesterCodes(
  tx: Transaction, i: { readonly now: Date; readonly batch?: string; readonly ids?: readonly string[] },
): Promise<TesterCodeRow[]> {
  return (await tx.query<TesterCodeRow>(
    `SELECT id, batch, code_hash AS "codeHash", bound_email AS email, expires_at AS "expiresAt", approved_by AS "approvedBy",
       created_by AS "createdBy", CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN revoked_at IS NOT NULL THEN 'revoked'
         WHEN expires_at <= $1 THEN 'expired' ELSE 'open' END AS state
     FROM tester_codes WHERE ($2::text IS NULL OR batch=$2) AND ($3::uuid[] IS NULL OR id=ANY($3))
     ORDER BY created_at DESC, batch, bound_email, id`, [i.now, i.batch ?? null, i.ids ?? null])).rows;
}

/** One approval makes one batch, so a batch name works once. An expired code gives its address back first. Answers how many did. */
export async function issueTesterCodes(tx: Transaction, i: {
  readonly batch: string; readonly expiresAt: Date; readonly approvedBy: string; readonly by: string; readonly now: Date;
  readonly codes: readonly { readonly id: string; readonly email: string; readonly codeHash: string }[];
}): Promise<{ readonly emailsErased: number }> {
  const life = i.expiresAt.getTime() - i.now.getTime(), emails = i.codes.map((c) => c.email);
  if (!(life > 0 && life <= TESTER_CODE_MAX_DAYS * DAY_MS))
    throw new ValidationFailed(`A batch must expire within ${TESTER_CODE_MAX_DAYS} days from now`);
  if (emails.length < 1 || emails.length > TESTER_BATCH_MAX) throw new ValidationFailed(`A batch has 1 to ${TESTER_BATCH_MAX} addresses`);
  await advisoryLock(tx, "tester-codes:issue");
  if (await has(tx, "SELECT 1 FROM tester_codes WHERE batch=$1 LIMIT 1", [i.batch])) throw new Conflict("This batch name was already used");
  const erased = await tx.query("UPDATE tester_codes SET bound_email=NULL WHERE bound_email=ANY($1::text[]) AND expires_at <= $2", [emails, i.now]);
  const open = await tx.query<{ id: string }>("SELECT id FROM tester_codes WHERE bound_email=ANY($1::text[]) ORDER BY id", [emails]);
  if (open.rows.length > 0)
    throw new Conflict(`These open codes already hold an address of this batch: ${open.rows.map((r) => r.id).join(", ")}`);
  await tx.query(`INSERT INTO tester_codes (id, code_hash, bound_email, batch, expires_at, approved_by, created_by, created_at)
    SELECT c.id, c.code_hash, c.email, $4, $5, $6, $7, $8 FROM unnest($1::uuid[], $2::text[], $3::text[]) AS c(id, code_hash, email)`,
  [i.codes.map((c) => c.id), i.codes.map((c) => c.codeHash), emails, i.batch, i.expiresAt, i.approvedBy, i.by, i.now]);
  return { emailsErased: erased.rowCount ?? 0 };
}

/** Revokes the codes of `which` that nobody used, expired ones too, and erases their addresses. Answers their ids. */
export async function revokeTesterCodes(tx: Transaction, i: {
  readonly which: { readonly batch: string } | { readonly ids: readonly string[] }; readonly by: string; readonly now: Date;
}): Promise<string[]> {
  const ids = "ids" in i.which ? [...new Set(i.which.ids)] : null;
  const { rows } = await tx.query<{ id: string }>(`UPDATE tester_codes SET revoked_at=$3, revoked_by=$4, bound_email=NULL
    WHERE redeemed_at IS NULL AND revoked_at IS NULL AND ($1::uuid[] IS NULL OR id=ANY($1)) AND ($2::text IS NULL OR batch=$2)
    RETURNING id`, [ids, "batch" in i.which ? i.which.batch : null, i.now, i.by]);
  const missing = ids?.filter((id) => !rows.some((r) => r.id === id)) ?? [];
  if (missing.length > 0) throw new Conflict(`These are not unused codes: ${missing.join(", ")}`);
  return rows.map((r) => r.id).sort();
}

/** The retention sweep. Answers how many addresses it erased. */
export async function eraseExpiredTesterEmails(tx: Transaction, now: Date): Promise<number> {
  const before = new Date(now.getTime() - TESTER_EMAIL_KEPT_DAYS * DAY_MS);
  return (await tx.query("UPDATE tester_codes SET bound_email=NULL WHERE bound_email IS NOT NULL AND expires_at <= $1", [before])).rowCount ?? 0;
}
