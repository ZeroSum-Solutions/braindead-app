// Member actions: invite, change role, remove (owners only, exclusive membership lock).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { pgErrCode, pgErrConstraint, qAll, qFirst, qHit } from "../common.js";
import { idInUse, iso, parseOrFail, tenantVisible } from "../crm/rows.js";
import { lockMembership, requireMember } from "./access.js";

interface MemberRow {
  id: string; tenant_id: string; email: string; user_id: string | null;
  role: C.MemberRole; created_at: Date; updated_at: Date;
}
export const memberColumns = "id,tenant_id,email,user_id,role::text AS role,created_at,updated_at";
export const memberRecord = (r: MemberRow): C.MemberRecord => ({
  id: r.id, tenantId: r.tenant_id, email: r.email, userId: r.user_id, role: r.role,
  status: r.user_id === null ? "invited" : "active", createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const loadMember = (tx: Transaction, tId: string, id: string) =>
  qFirst<MemberRow>(tx, `SELECT ${memberColumns} FROM tenant_members WHERE tenant_id=$1 AND id=$2`, [tId, id]);
const requireOwner = (tx: Transaction, tId: string, actor: string) => requireMember(tx, tId, actor, "members", "exclusive");
async function guardLastOwner(tx: Transaction, tId: string, member: MemberRow) {
  if (member.role !== "owner" || member.user_id === null) return;
  const row = await qFirst<{ n: string }>(tx,
    "SELECT count(*) AS n FROM tenant_members WHERE tenant_id=$1 AND role='owner' AND user_id IS NOT NULL", [tId]);
  if (Number(row!.n) < 2) throw new C.Conflict("A business needs at least one owner", { reason: "last_owner" });
}
const resolveExisting: ActionHandler["resolveTarget"] = async (tx, target) => {
  if (target.type !== "member") return null;
  await lockMembership(tx, target.tenantId, "exclusive");
  return (await loadMember(tx, target.tenantId, target.id)) ? { tenantId: target.tenantId, type: "member", id: target.id } : null;
};
export const inviteMemberHandler: ActionHandler = {
  async resolveTarget(tx, target) {
    if (target.type !== "member" || !(await tenantVisible(tx, target.tenantId))) return null;
    await lockMembership(tx, target.tenantId, "exclusive");
    if (await loadMember(tx, target.tenantId, target.id)) throw idInUse("member");
    return { tenantId: target.tenantId, type: "member", id: target.id };
  },
  async handle({ tx, command, binding: { tenantId: t, actorId }, now }) {
    await requireOwner(tx, t, actorId);
    const { payload: p } = parseOrFail(C.inviteMemberCommandSchema, command);
    if (await qHit(tx, "SELECT 1 FROM tenant_members WHERE tenant_id=$1 AND email=$2", [t, p.email]))
      throw new C.Conflict("That email is already a member", { reason: "member_exists" });
    const row = (await qFirst<MemberRow>(tx, `INSERT INTO tenant_members (tenant_id,id,email,role,invited_by,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING ${memberColumns}`, [t, p.memberId, p.email, p.role, actorId, now]))!;
    const rec = memberRecord(row);
    return { result: rec, event: { type: "member.invited", payload: { memberId: rec.id, email: rec.email, role: rec.role } } };
  },
  mapError(err) {
    if (pgErrCode(err) !== "23505") return undefined;
    const c = pgErrConstraint(err);
    return c === "tenant_members_tenant_email" ? new C.Conflict("That email is already a member", { reason: "member_exists" })
      : c === "tenant_members_pkey" ? idInUse("member") : undefined;
  },
};
const memberMut = (fn: (tx: Transaction, tId: string, cmd: C.ActionCommand, now: Date) => Promise<C.JsonValue>): ActionHandler => ({
  resolveTarget: resolveExisting,
  handle: async ({ tx, command, binding: { tenantId, actorId }, now }) => {
    await requireOwner(tx, tenantId, actorId);
    return { result: await fn(tx, tenantId, command, now) };
  },
});
export const changeMemberRoleHandler = memberMut(async (tx, tId, cmd, now) => {
  const { payload: p } = parseOrFail(C.changeMemberRoleCommandSchema, cmd), member = (await loadMember(tx, tId, p.memberId))!;
  if (member.role === p.role) return memberRecord(member);
  await guardLastOwner(tx, tId, member);
  // approvals.md A-18: who no longer approves gets no alerts, also not after a later change back.
  if (!C.roleCan(p.role, "approve")) await tx.query("DELETE FROM alert_devices WHERE tenant_id=$1 AND member_id=$2", [tId, p.memberId]);
  return memberRecord((await qFirst<MemberRow>(tx,
    `UPDATE tenant_members SET role=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2 RETURNING ${memberColumns}`,
    [tId, p.memberId, p.role, now]))!);
});
export const removeMemberHandler = memberMut(async (tx, tId, cmd) => {
  const { payload: p } = parseOrFail(C.removeMemberCommandSchema, cmd);
  await guardLastOwner(tx, tId, (await loadMember(tx, tId, p.memberId))!);
  await tx.query("DELETE FROM tenant_members WHERE tenant_id=$1 AND id=$2", [tId, p.memberId]);
  return { id: p.memberId, removed: true };
});
export const memberHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "member.invite": inviteMemberHandler, "member.change-role": changeMemberRoleHandler, "member.remove": removeMemberHandler,
});
export const listMembers = async (tx: Transaction, tenantId: string): Promise<C.MemberRecord[]> =>
  (await qAll<MemberRow>(tx, `SELECT ${memberColumns} FROM tenant_members WHERE tenant_id=$1 ORDER BY created_at,email`,
    [tenantId])).map(memberRecord);
