// Approval rows and shared checks (approvals.md A-3, A-7, A-10, A-15, A-16). The A-11 reads are in reads.ts.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qFirst, readLocked } from "../common.js";
import { deliveryContentDigest } from "../delivery/policy.js";
import { sendDigest } from "../templates/render.js";

const SEND_REPLY_ACTION = "inbox.reply.send";
export interface ApprovalRow {
  id: string; tenant_id: string; action_type: string; target_type: string; target_id: string;
  payload: C.JsonValue; summary: string; status: C.ApprovalStatus; requested_by: string; requested_at: Date;
  expires_at: Date; decided_by: string | null; decided_at: Date | null; decision_note: string | null;
  revoked_by: string | null; revoked_at: Date | null; revoke_note: string | null; executed_action_id: string | null;
  send_contact_id: string | null; send_channel: "email" | "sms" | null; send_subject: string | null; send_body: string | null;
}
export const APPROVAL_COLUMNS = `a.id,a.tenant_id,a.action_type,a.target_type,a.target_id,a.payload,a.summary,a.status,
  a.requested_by,a.requested_at,a.expires_at,a.decided_by,a.decided_at,a.decision_note,a.revoked_by,
  a.revoked_at,a.revoke_note,r.contact_id AS send_contact_id,r.channel::text AS send_channel,
  r.subject AS send_subject,r.body AS send_body,x.id AS executed_action_id`;
export const APPROVAL_FROM = `approvals a
  LEFT JOIN actions x ON x.tenant_id=a.tenant_id AND x.approval_reference IS NOT NULL AND ((x.approval_reference->>'id')::uuid)=a.id
  LEFT JOIN inbox_replies r ON a.action_type='${SEND_REPLY_ACTION}' AND a.target_type='inbox_reply'
    AND r.tenant_id=a.tenant_id AND r.id=a.target_id`;
/** A-3: pending and approved approvals expire at `expires_at`; computed on read. */
export const standing = (r: Pick<ApprovalRow, "status" | "expires_at">, now: Date): C.ApprovalStanding =>
  (r.status === "pending" || r.status === "approved") && now.getTime() >= r.expires_at.getTime() ? "expired" : r.status;
const iso = (v: Date | null) => v?.toISOString() ?? null;
function sendView(r: ApprovalRow): C.ApprovalSend | null {
  if (r.send_contact_id === null || r.send_channel === null || r.send_body === null) return null;
  const bound = asObj(r.payload)?.destination;
  return {
    contactId: r.send_contact_id, channel: r.send_channel,
    destination: typeof bound === "string" ? bound : null, subject: r.send_subject, body: r.send_body,
  };
}
/** As an action stores it: without the names that only the A-11 reads add (A-17). */
export const approvalRecord = (r: ApprovalRow, now: Date): C.ApprovalRecord => ({
  id: r.id, tenantId: r.tenant_id, actionType: r.action_type,
  target: { tenantId: r.tenant_id, type: r.target_type, id: r.target_id }, payload: r.payload, summary: r.summary,
  status: r.status, standing: standing(r, now), requestedBy: r.requested_by, requestedAt: r.requested_at.toISOString(),
  expiresAt: r.expires_at.toISOString(), decidedBy: r.decided_by, decidedAt: iso(r.decided_at), decisionNote: r.decision_note,
  revokedBy: r.revoked_by, revokedAt: iso(r.revoked_at), revokeNote: r.revoke_note,
  executedActionId: r.executed_action_id, send: sendView(r),
});
export const loadApproval = async (tx: Transaction, tId: string, id: string, lock?: "update" | "share") => {
  const read = () => qFirst<ApprovalRow>(tx, `SELECT ${APPROVAL_COLUMNS} FROM ${APPROVAL_FROM}
    WHERE a.tenant_id=$1 AND a.id=$2${lock ? ` FOR ${lock.toUpperCase()} OF a` : ""}`, [tId, id]);
  return (await (lock ? readLocked(read) : read())) ?? null;
};
export const insertApproval = (tx: Transaction, tId: string, requestedBy: string, now: Date, r: {
  approvalId: string; summary: string; expiresInMinutes: number;
  action: { actionType: string; target: { type: string; id: string }; payload: C.JsonValue };
}) => tx.query(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [tId, r.approvalId, r.action.actionType, r.action.target.type, r.action.target.id,
    JSON.stringify(r.action.payload), r.summary, requestedBy, now, new Date(now.getTime() + r.expiresInMinutes * 60_000)]);
export const approvedBinding = (r: ApprovalRow): C.ActionBinding | null =>
  r.status !== "approved" || r.decided_by === null ? null : {
    tenantId: r.tenant_id, actorId: r.decided_by, actionType: r.action_type,
    target: { tenantId: r.tenant_id, type: r.target_type, id: r.target_id },
    payload: r.payload, approvalReference: { tenantId: r.tenant_id, id: r.id },
  };
/** A-7: under shared lock, return binding iff approved and unexpired at post-lock clock read. */
export async function resolveStoredApproval(tx: Transaction, tId: string, id: string, now: () => Date) {
  const row = await loadApproval(tx, tId, id, "share");
  if (!row) throw new C.TenantDenied();
  const current = standing(row, now());
  if (current === "expired") throw new C.Conflict("The approval has expired", { reason: "approval_expired" });
  const binding = approvedBinding(row);
  if (current !== "approved" || !binding) throw new C.Conflict("The approval is not approved", { reason: "approval_not_approved" });
  return binding;
}
export type ApprovalCheck =
  | { readonly kind: "stored"; readonly standing: C.ApprovalStanding; readonly approval: C.ApprovalRecord;
      readonly binding: C.ActionBinding | null; readonly contentMatches: boolean }
  | { readonly kind: "direct" }
  | { readonly kind: "standing"; readonly standing: C.ApprovalStanding; readonly current: boolean; readonly contentMatches: boolean };
export interface DeliveredContent { readonly messageId: string; readonly contentDigest: string }
interface QueuePayload {
  standingApprovalId?: string; templateRevisionId?: string; contactId?: string;
  messageId?: string; values?: Record<string, string>; destination?: string;
}
export async function checkApproval(
  tx: Transaction, tId: string, approvalId: string, now: Date, content?: DeliveredContent,
): Promise<ApprovalCheck> {
  const row = await loadApproval(tx, tId, approvalId);
  if (!row) return { kind: "direct" };
  const current = standing(row, now), send = row.action_type === SEND_REPLY_ACTION ? sendView(row) : null;
  const replyId = asObj(row.payload)?.replyId;
  const contentMatches = !content || !send || typeof replyId !== "string" || content.contentDigest === deliveryContentDigest({
    messageId: replyId, contactId: send.contactId, channel: send.channel, purpose: "transactional",
    subject: send.subject, body: send.body, destination: send.destination,
  });
  return { kind: "stored", standing: current, approval: approvalRecord(row, now),
    binding: current === "approved" ? approvedBinding(row) : null, contentMatches };
}
async function standingCheck(
  tx: Transaction, tId: string, p: QueuePayload, now: Date, content?: DeliveredContent,
): Promise<ApprovalCheck> {
  const gone: ApprovalCheck = { kind: "standing", standing: "revoked", current: false, contentMatches: false };
  if (!p.standingApprovalId || !p.templateRevisionId || !p.contactId || !p.messageId || !p.values) return gone;
  const approval = await loadApproval(tx, tId, p.standingApprovalId);
  const rev = await qFirst<{
    channel: "email" | "sms"; purpose: "transactional" | "marketing"; subject: string | null; body: string;
    standing_approval_id: string | null; revision: number; current_revision: number;
  }>(tx, `SELECT r.channel,r.purpose,r.subject,r.body,r.standing_approval_id,r.revision,t.current_revision
       FROM message_template_revisions r JOIN message_templates t ON t.tenant_id=r.tenant_id AND t.id=r.template_id
      WHERE r.tenant_id=$1 AND r.id=$2`, [tId, p.templateRevisionId]);
  if (!approval || !rev) return gone;
  const current = rev.revision === rev.current_revision && rev.standing_approval_id === approval.id;
  const d = sendDigest(rev, p.values, p.messageId, p.contactId, p.destination ?? null);
  return { kind: "standing", standing: standing(approval, now), current, contentMatches: !content || content.contentDigest === d };
}
export async function approvalForAction(
  tx: Transaction, tId: string, actionId: string, now: Date, content?: DeliveredContent,
): Promise<ApprovalCheck | null> {
  const a = await qFirst<{ action_type: string; payload: QueuePayload; approval_id: string | null }>(tx,
    "SELECT action_type,payload,approval_reference->>'id' AS approval_id FROM actions WHERE tenant_id=$1 AND id=$2", [tId, actionId]);
  if (!a) return null;
  return C.queueActionKind(a.action_type) ? standingCheck(tx, tId, a.payload, now, content)
    : a.approval_id === null ? { kind: "direct" } : checkApproval(tx, tId, a.approval_id, now, content);
}
