// Approval actions (approvals.md A-5, A-6, A-8).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { requireReplyRunning } from "../agents/stop.js";
import { pgErrCode, pgErrConstraint } from "../common.js";
import { idInUse, parseOrFail, tenantVisible } from "../crm/rows.js";
import { SEND_REPLY_ACTION, replySendPayload } from "../inbox/replies.js";
import { PUBLIC_REQUEST_ACTION } from "../intake/public-request.js";
import { requireMember } from "../members/access.js";
import { cannotBeApproved } from "./policy.js";
import { approvalRecord, loadApproval, standing } from "./records.js";

const result = async (tx: Transaction, tId: string, id: string, now: Date, status: string, key: string, actor: string) => {
  const row = await loadApproval(tx, tId, id);
  if (!row) throw new C.TenantDenied();
  const r = approvalRecord(row, now);
  return { result: r, event: { type: `approval.${status}`, payload: { approvalId: r.id, actionType: r.actionType, [key]: actor } } };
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
  async handle({ tx, command, binding: { tenantId: t, actorId }, now }) {
    await requireMember(tx, t, actorId, null);
    const { payload: p } = parseOrFail(C.requestApprovalCommandSchema, command), { action } = p;
    if (cannotBeApproved(action.actionType) || action.actionType === PUBLIC_REQUEST_ACTION)
      throw new C.ValidationFailed("That action cannot be approved");
    // A-16: bind server-read destination address; requester cannot name one.
    const proposed = action.actionType === SEND_REPLY_ACTION && action.target.type === "inbox_reply"
      ? await replySendPayload(tx, t, action.target.id) : action.payload;
    await tx.query(
      `INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [t, p.approvalId, action.actionType, action.target.type, action.target.id, JSON.stringify(proposed),
        p.summary, actorId, now, new Date(now.getTime() + p.expiresInMinutes * 60_000)]);
    return result(tx, t, p.approvalId, now, "requested", "requestedBy", actorId);
  },
  mapError: (err) => pgErrCode(err) === "23505" && pgErrConstraint(err) === "approvals_pkey"
    ? new C.Conflict("The approval ID is already in use", { reason: "id_in_use" }) : undefined,
};
type ApprovalRowNonNull = NonNullable<Awaited<ReturnType<typeof loadApproval>>>;
type DecisionParser = {
  safeParse(v: unknown): { success: true; data: { payload: { approvalId: string; note?: string | undefined } } }
    | { success: false; error: { message: string } };
};
const transition = (
  status: "approved" | "rejected" | "revoked", schema: DecisionParser,
  perm: C.Permission | null, cols: string, actorKey: string, postLockClock: boolean,
  guard: (row: ApprovalRowNonNull, access: Awaited<ReturnType<typeof requireMember>>, actorId: string, now: Date) => void,
  check?: (tx: Transaction, tId: string, row: ApprovalRowNonNull) => Promise<unknown>,
): ActionHandler => ({
  resolveTarget: resolveExisting,
  async handle({ tx, command, binding: { tenantId: t, actorId }, now: initial, clock }) {
    const access = await requireMember(tx, t, actorId, perm);
    const { payload: p } = parseOrFail(schema, command);
    const row = (await loadApproval(tx, t, p.approvalId, "update"))!;
    const now = postLockClock ? clock() : initial; // A-3: post-lock read counts lock wait toward expiry.
    guard(row, access, actorId, now);
    await check?.(tx, t, row);
    await tx.query(`UPDATE approvals SET status=$3,${cols} WHERE tenant_id=$1 AND id=$2`,
      [t, p.approvalId, status, actorId, now, p.note ?? null]);
    return result(tx, t, p.approvalId, now, status, actorKey, actorId);
  },
});
const decide = (status: "approved" | "rejected", schema: DecisionParser, check?: Parameters<typeof transition>[7]) => transition(
  status, schema, "approve", "decided_by=$4,decided_at=$5,decision_note=$6", "decidedBy", true,
  (row, _a, _u, now) => {
    if (row.status !== "pending") throw new C.Conflict("The approval was already decided", { reason: "approval_not_pending" });
    if (standing(row, now) === "expired") throw new C.Conflict("The approval has expired", { reason: "approval_expired" });
  }, check);
export const approveApprovalHandler = decide("approved", C.approveApprovalCommandSchema,
  // Refused before it is marked approved: an order reply whose customer has another address now (connections.md C-33), and an
  // agent's draft while the agents are stopped (agents.md G-28).
  async (tx, t, row) => {
    if (row.action_type !== SEND_REPLY_ACTION || row.target_type !== "inbox_reply") return;
    await replySendPayload(tx, t, row.target_id);
    await requireReplyRunning(tx, t, row.target_id);
  });
export const rejectApprovalHandler = decide("rejected", C.rejectApprovalCommandSchema);
export const revokeApprovalHandler = transition("revoked", C.revokeApprovalCommandSchema, null,
  "revoked_by=$4,revoked_at=$5,revoke_note=$6", "revokedBy", false, (row, access, actorId) => {
    const approver = C.roleCan(access.role, "approve");
    const allowed = row.status === "approved" ? approver
      : row.status === "pending" ? approver || row.requested_by === actorId : null;
    if (allowed === null) throw new C.Conflict("The approval cannot be revoked", { reason: "approval_not_revocable" });
    if (!allowed) throw new C.TenantDenied();
  });
export const approvalHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  "approval.request": requestApprovalHandler, "approval.approve": approveApprovalHandler,
  "approval.reject": rejectApprovalHandler, "approval.revoke": revokeApprovalHandler,
});
