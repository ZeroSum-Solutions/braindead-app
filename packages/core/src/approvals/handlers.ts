// Approval actions (approvals.md A-5, A-6, A-8).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { idInUse, parseOrFail, pgCode, pgConstraint, tenantVisible } from "../crm/rows.js";
import { SEND_REPLY_ACTION, replySendPayload } from "../inbox/replies.js";
import { PUBLIC_REQUEST_ACTION } from "../intake/public-request.js";
import { requireMember } from "../members/access.js";
import { cannotBeApproved } from "./policy.js";
import { approvalRecord, loadApproval, standing } from "./records.js";

const result = async (tx: Transaction, tId: string, id: string, now: Date, ev: string, key: string, actor: string) => {
  const row = await loadApproval(tx, tId, id);
  if (!row) throw new C.TenantDenied();
  const record = approvalRecord(row, now);
  return { result: record, event: { type: ev, payload: { approvalId: record.id, actionType: record.actionType, [key]: actor } } };
};
const resolveExisting: ActionHandler["resolveTarget"] = async (tx, target) => {
  if (target.type !== "approval") throw new C.ValidationFailed("Approval actions require an approval target");
  return (await loadApproval(tx, target.tenantId, target.id)) ? { tenantId: target.tenantId, type: "approval", id: target.id } : null;
};
export const requestApprovalHandler: ActionHandler = {
  async resolveTarget(tx, target) {
    if (target.type !== "approval") throw new C.ValidationFailed("Approval actions require an approval target");
    if (!(await tenantVisible(tx, target.tenantId))) return null;
    if (await loadApproval(tx, target.tenantId, target.id)) throw idInUse("approval");
    return { tenantId: target.tenantId, type: "approval", id: target.id };
  },
  async handle({ tx, command, binding, now }) {
    await requireMember(tx, binding.tenantId, binding.actorId, null);
    const { payload } = parseOrFail(C.requestApprovalCommandSchema, command);
    const { action } = payload;
    if (cannotBeApproved(action.actionType) || action.actionType === PUBLIC_REQUEST_ACTION)
      throw new C.ValidationFailed("That action cannot be approved");
    const expiresAt = new Date(now.getTime() + payload.expiresInMinutes * 60_000);
    // A-16: bind server-read destination address; requester cannot name one.
    const proposed = action.actionType === SEND_REPLY_ACTION && action.target.type === "inbox_reply"
      ? await replySendPayload(tx, binding.tenantId, action.target.id) : action.payload;
    await tx.query(
      `INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [binding.tenantId, payload.approvalId, action.actionType, action.target.type, action.target.id,
        JSON.stringify(proposed), payload.summary, binding.actorId, now, expiresAt]);
    return result(tx, binding.tenantId, payload.approvalId, now, "approval.requested", "requestedBy", binding.actorId);
  },
  mapError: (err) => pgCode(err) === "23505" && pgConstraint(err) === "approvals_pkey"
    ? new C.Conflict("The approval ID is already in use", { reason: "id_in_use" }) : undefined,
};
const decide = (decision: "approved" | "rejected"): ActionHandler => ({
  resolveTarget: resolveExisting,
  async handle({ tx, command, binding, clock }) {
    await requireMember(tx, binding.tenantId, binding.actorId, "approve");
    const { payload } = decision === "approved"
      ? parseOrFail(C.approveApprovalCommandSchema, command) : parseOrFail(C.rejectApprovalCommandSchema, command);
    const row = (await loadApproval(tx, binding.tenantId, payload.approvalId, "update"))!;
    const now = clock(); // A-3: post-lock read counts lock wait toward expiry.
    if (row.status !== "pending") throw new C.Conflict("The approval was already decided", { reason: "approval_not_pending" });
    if (standing(row, now) === "expired") throw new C.Conflict("The approval has expired", { reason: "approval_expired" });
    await tx.query(
      "UPDATE approvals SET status=$3,decided_by=$4,decided_at=$5,decision_note=$6 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, payload.approvalId, decision, binding.actorId, now, payload.note ?? null]);
    return result(tx, binding.tenantId, payload.approvalId, now, `approval.${decision}`, "decidedBy", binding.actorId);
  },
});
export const approveApprovalHandler = decide("approved");
export const rejectApprovalHandler = decide("rejected");
export const revokeApprovalHandler: ActionHandler = {
  resolveTarget: resolveExisting,
  async handle({ tx, command, binding, now }) {
    const access = await requireMember(tx, binding.tenantId, binding.actorId, null);
    const { payload } = parseOrFail(C.revokeApprovalCommandSchema, command);
    const row = (await loadApproval(tx, binding.tenantId, payload.approvalId, "update"))!;
    const approver = C.roleCan(access.role, "approve");
    const allowed = row.status === "approved" ? approver
      : row.status === "pending" ? approver || row.requested_by === binding.actorId : null;
    if (allowed === null) throw new C.Conflict("The approval cannot be revoked", { reason: "approval_not_revocable" });
    if (!allowed) throw new C.TenantDenied();
    await tx.query(
      "UPDATE approvals SET status='revoked',revoked_by=$3,revoked_at=$4,revoke_note=$5 WHERE tenant_id=$1 AND id=$2",
      [binding.tenantId, payload.approvalId, binding.actorId, now, payload.note ?? null]);
    return result(tx, binding.tenantId, payload.approvalId, now, "approval.revoked", "revokedBy", binding.actorId);
  },
};
export const approvalHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "approval.request": requestApprovalHandler, "approval.approve": approveApprovalHandler,
  "approval.reject": rejectApprovalHandler, "approval.revoke": revokeApprovalHandler,
});
