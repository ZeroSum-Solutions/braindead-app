import type { Pool } from "pg";
import { asService } from "@zs/db";
import { describeError } from "./hosted.js";

export interface TemporaryMemberRemoval {
  readonly ok: boolean;
  readonly detail: { readonly memberId: string; readonly deleted: boolean; readonly absent: boolean | "unreadable"; readonly error: string | null };
}

/** Temporary staff tenant_members row for check:hosted; tracked from insert-start so lost COMMITs still clean up. */
export function temporaryMember(service: Pool, tenantId: string, generateId: () => string) {
  const memberId = generateId();
  let sent = false;
  return {
    memberId,
    async add(user: { readonly email: string; readonly userId: string }): Promise<void> {
      sent = true;
      await asService(service, (tx) => tx.query(
        "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,'staff',now(),now())",
        [tenantId, memberId, user.email, user.userId]));
    },
    async remove(): Promise<TemporaryMemberRemoval | null> {
      if (!sent) return null;
      let deleted = false, error: string | null = null, absent: boolean | "unreadable";
      try {
        deleted = await asService(service, async (tx) =>
          (await tx.query("DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2", [tenantId, memberId])).rowCount === 1);
      } catch (caught) { error = describeError(caught); }
      try {
        absent = await asService(service, async (tx) =>
          (await tx.query("SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND id=$2", [tenantId, memberId])).rowCount === 0);
      } catch (caught) { absent = "unreadable"; error ??= describeError(caught); }
      return { ok: absent === true, detail: { memberId, deleted, absent, error } };
    },
  };
}
