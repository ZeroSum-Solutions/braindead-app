// M2a authorization: re-read tenant_members under advisory lock in every transaction.
import { TenantDenied, roleCan, type MemberRole, type Permission } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qFirst } from "../common.js";

export interface MemberAccess { readonly memberId: string; readonly role: MemberRole }
/** Non-UUID prefix avoids colliding with dispatcher's `${tenantId}:${idempotencyKey}` lock. */
export async function lockMembership(tx: Transaction, tenantId: string, mode: "shared" | "exclusive") {
  const lock = mode === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  await tx.query(`SELECT pg_catalog.${lock}(pg_catalog.hashtextextended($1, 0))`, [`tenant-members:${tenantId}`]);
}
export async function findMembership(tx: Transaction, tenantId: string, userId: string): Promise<MemberAccess | null> {
  const row = await qFirst<{ id: string; role: MemberRole }>(tx,
    "SELECT id, role::text AS role FROM tenant_members WHERE tenant_id=$1 AND user_id=$2", [tenantId, userId]);
  return row ? { memberId: row.id, role: row.role } : null;
}
export async function memberProfile(tx: Transaction, tenantId: string, memberId: string) {
  const row = await qFirst<{ business_name: string; email: string }>(tx,
    `SELECT t.name AS business_name, m.email FROM tenant_members m
      JOIN tenants t ON t.tenant_id=m.tenant_id WHERE m.tenant_id=$1 AND m.id=$2`, [tenantId, memberId]);
  if (!row) throw new TenantDenied();
  return { businessName: row.business_name, email: row.email };
}
export async function requireMember(
  tx: Transaction, tenantId: string, userId: string, perm: Permission | null, lock: "shared" | "exclusive" = "shared",
): Promise<MemberAccess> {
  await lockMembership(tx, tenantId, lock);
  const access = await findMembership(tx, tenantId, userId);
  if (!access || (perm !== null && !roleCan(access.role, perm))) throw new TenantDenied();
  return access;
}
