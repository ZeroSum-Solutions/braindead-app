import {
  Conflict, ValidationFailed, createOrFindContactCommandSchema,
  type ConsentEvidence, type CreateOrFindContactInput, type CreateOrFindContactResult,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import {
  actionHandler, all, clockInstant, contactColumns, contactRecord, idInUse, loadConsent, lockKey,
  one, tenantVisible, withRetrySavepoint, type ConsentRow, type ContactRow,
} from "./rows.js";

const CHANNELS = ["email", "sms"] as const;
const toMicros = (instant: string): bigint => BigInt(new Date(instant).getTime()) * 1000n;

/** C-10 / C-11: whether incoming evidence replaces the stored channel record. */
export function shouldWriteConsent(
  mode: CreateOrFindContactInput["mode"],
  existing: Pick<ConsentRow, "status" | "recorded_us"> | undefined,
  incoming: ConsentEvidence | null,
): boolean {
  if (incoming === null) return false;
  if (existing === undefined) return true;
  if (mode === "import") return false;
  const incomingAt = toMicros(incoming.recordedAt);
  const existingAt = BigInt(existing.recorded_us);
  if (incomingAt !== existingAt) return incomingAt > existingAt;
  return incoming.status === "denied" && existing.status === "granted"; // Tie: denial wins.
}

/** Serialize claims on each identity key; shared with booking.public_request and voice. */
export async function lockIdentities(
  tx: Transaction, tenantId: string, input: Pick<CreateOrFindContactInput, "email" | "phone" | "contactId">,
): Promise<void> {
  const keys = [
    input.email === null ? null : `crm:contact:email:${tenantId}:${input.email}`,
    input.phone === null ? null : `crm:contact:phone:${tenantId}:${input.phone}`,
    `crm:contact:id:${tenantId}:${input.contactId}`,
  ].filter((k): k is string => k !== null).sort();
  for (const key of keys) await lockKey(tx, key);
}

async function attempt(
  tx: Transaction, tenantId: string, input: CreateOrFindContactInput, now: string,
): Promise<CreateOrFindContactResult> {
  // Lock matching rows in id order so concurrent claims cannot deadlock.
  const locked = await all<ContactRow>(tx,
    `SELECT ${contactColumns} FROM crm_contacts
      WHERE tenant_id=$1 AND (id=$2 OR normalized_email=$3 OR e164_phone=$4) ORDER BY id FOR UPDATE`,
    [tenantId, input.contactId, input.email, input.phone]);
  const byEmail = input.email === null ? undefined : locked.find((r) => r.normalized_email === input.email);
  const byPhone = input.phone === null ? undefined : locked.find((r) => r.e164_phone === input.phone);
  const byId = locked.find((r) => r.id === input.contactId);
  if (byEmail && byPhone && byEmail.id !== byPhone.id)
    throw new Conflict("Email and phone belong to different contacts", { reason: "split_identity" });
  const match = byEmail ?? byPhone;
  if (match && ((input.email !== null && match.normalized_email !== null && match.normalized_email !== input.email)
    || (input.phone !== null && match.e164_phone !== null && match.e164_phone !== input.phone)))
    throw new Conflict("Supplied identity differs from the matched contact", { reason: "identity_mismatch" });
  if (byId && (!match || match.id !== byId.id)) throw idInUse("contact");

  const created = !match;
  let row = match ?? (await one<ContactRow>(tx,
    `INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING ${contactColumns}`,
    [tenantId, input.contactId, input.displayName, input.email, input.phone, now]))!;
  // Fill only absent values; never overwrite stored identity or name (C-6).
  const fill = {
    display_name: row.display_name ?? input.displayName,
    normalized_email: row.normalized_email ?? input.email,
    e164_phone: row.e164_phone ?? input.phone,
  };
  let changed = !created && (fill.display_name !== row.display_name
    || fill.normalized_email !== row.normalized_email || fill.e164_phone !== row.e164_phone);
  const existingConsent = await loadConsent(tx, tenantId, row.id);
  for (const ch of CHANNELS) {
    const incoming = input.consent[ch];
    if (!shouldWriteConsent(input.mode, existingConsent.get(ch), incoming) || incoming === null) continue;
    await tx.query(
      `INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)
       VALUES ($1,$2,$3::crm_consent_channel,$4::crm_consent_status,$5,$6)
       ON CONFLICT (tenant_id,contact_id,channel)
       DO UPDATE SET status=EXCLUDED.status, source=EXCLUDED.source, recorded_at=EXCLUDED.recorded_at`,
      [tenantId, row.id, ch, incoming.status, incoming.source, incoming.recordedAt]);
    if (!created) changed = true;
  }
  if (changed) {
    row = (await one<ContactRow>(tx,
      `UPDATE crm_contacts SET display_name=$3, normalized_email=$4, e164_phone=$5, updated_at=$6
        WHERE tenant_id=$1 AND id=$2 RETURNING ${contactColumns}`,
      [tenantId, row.id, fill.display_name, fill.normalized_email, fill.e164_phone, now]))!;
  }
  return { contact: contactRecord(row, await loadConsent(tx, tenantId, row.id)), created };
}

export const createOrFindContactHandler = actionHandler(
  async (tx, target) => target.type === "contact" && await tenantVisible(tx, target.tenantId)
    ? { tenantId: target.tenantId, type: "contact", id: target.id } : null,
  createOrFindContactCommandSchema,
  async ({ tx, binding, now, payload: input }) => {
    const at = clockInstant(now);
    for (const ch of CHANNELS) {
      const ev = input.consent[ch];
      if (ev && new Date(ev.recordedAt).getTime() > now.getTime())
        throw new ValidationFailed(`The ${ch} consent evidence is dated after now`);
    }
    await lockIdentities(tx, binding.tenantId, input);
    // Uniqueness race aborts only the savepoint; retry re-reads inside the same tx (C-8).
    return { result: await withRetrySavepoint(tx, "crm_contact_claim", () => attempt(tx, binding.tenantId, input, at)) };
  },
);
