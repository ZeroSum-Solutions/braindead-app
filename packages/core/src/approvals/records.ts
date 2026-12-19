// Approval rows and shared checks (approvals.md A-3, A-7, A-10, A-11, A-15, A-16).
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { deliveryContentDigest } from "../delivery/policy.js";
import { decodeCursor, encodeCursor, microsToTimestamp, timestampToMicros } from "../reads/cursor.js";
import { page } from "../reads/page.js";
import { sendDigest } from "../templates/render.js";

const SEND_REPLY_ACTION = "inbox.reply.send";
export interface ApprovalRow {
  id: string; tenant_id: string; action_type: string; target_type: string; target_id: string;
  payload: C.JsonValue; summary: string; status: C.ApprovalStatus; requested_by: string; requested_at: Date;
  expires_at: Date; decided_by: string | null; decided_at: Date | null; decision_note: string | null;
  revoked_by: string | null; revoked_at: Date | null; revoke_note: string | null; executed_action_id: string | null;
  send_contact_id: string | null; send_channel: "email" | "sms" | null; send_subject: string | null; send_body: string | null;
}
const SELECT = `SELECT a.id,a.tenant_id,a.action_type,a.target_type,a.target_id,a.payload,a.summary,a.status,
  a.requested_by,a.requested_at,a.expires_at,a.decided_by,a.decided_at,a.decision_note,a.revoked_by,
  a.revoked_at,a.revoke_note,r.contact_id AS send_contact_id,r.channel::text AS send_channel,
  r.subject AS send_subject,r.body AS send_body,x.id AS executed_action_id FROM approvals a
  LEFT JOIN actions x ON x.tenant_id=a.tenant_id AND x.approval_reference IS NOT NULL
    AND ((x.approval_reference->>'id')::uuid)=a.id
  LEFT JOIN inbox_replies r ON a.action_type='${SEND_REPLY_ACTION}' AND a.target_type='inbox_reply'
    AND r.tenant_id=a.tenant_id AND r.id=a.target_id`;
/** A-3: pending and approved approvals expire at `expires_at`; computed on read. */
export const standing = (r: Pick<ApprovalRow, "status" | "expires_at">, now: Date): C.ApprovalStanding =>
  (r.status === "pending" || r.status === "approved") && now.getTime() >= r.expires_at.getTime() ? "expired" : r.status;
const iso = (v: Date | null) => v?.toISOString() ?? null;
const field = (p: C.JsonValue, k: string) => p !== null && typeof p === "object" && !Array.isArray(p) ? p[k] : undefined;
function sendView(r: ApprovalRow): C.ApprovalSend | null {
  if (r.send_contact_id === null || r.send_channel === null || r.send_body === null) return null;
  const bound = field(r.payload, "destination");
  return {
    contactId: r.send_contact_id, channel: r.send_channel,
    destination: typeof bound === "string" ? bound : null, subject: r.send_subject, body: r.send_body,
  };
}
export const approvalRecord = (r: ApprovalRow, now: Date): C.ApprovalRecord => ({
  id: r.id, tenantId: r.tenant_id, actionType: r.action_type,
  target: { tenantId: r.tenant_id, type: r.target_type, id: r.target_id },
  payload: r.payload, summary: r.summary, status: r.status, standing: standing(r, now),
  requestedBy: r.requested_by, requestedAt: r.requested_at.toISOString(), expiresAt: r.expires_at.toISOString(),
  decidedBy: r.decided_by, decidedAt: iso(r.decided_at), decisionNote: r.decision_note,
  revokedBy: r.revoked_by, revokedAt: iso(r.revoked_at), revokeNote: r.revoke_note,
  executedActionId: r.executed_action_id, send: sendView(r),
});
export async function loadApproval(tx: Transaction, tId: string, id: string, lock?: "update" | "share") {
  const sfx = lock ? ` FOR ${lock === "update" ? "UPDATE" : "SHARE"} OF a` : "";
  return (await tx.query<ApprovalRow>(`${SELECT} WHERE a.tenant_id=$1 AND a.id=$2${sfx}`, [tId, id])).rows[0] ?? null;
}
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
  if (current !== "approved" || !binding)
    throw new C.Conflict("The approval is not approved", { reason: "approval_not_approved" });
  return binding;
}
export type ApprovalCheck =
  | {
      readonly kind: "stored"; readonly standing: C.ApprovalStanding; readonly approval: C.ApprovalRecord;
      readonly binding: C.ActionBinding | null; readonly contentMatches: boolean;
    }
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
  const current = standing(row, now);
  const send = row.action_type === SEND_REPLY_ACTION ? sendView(row) : null;
  const replyId = field(row.payload, "replyId");
  const contentMatches = !content || !send || typeof replyId !== "string"
    || content.contentDigest === deliveryContentDigest({
      messageId: replyId, contactId: send.contactId, channel: send.channel, purpose: "transactional",
      subject: send.subject, body: send.body, destination: send.destination,
    });
  return {
    kind: "stored", standing: current, approval: approvalRecord(row, now),
    binding: current === "approved" ? approvedBinding(row) : null, contentMatches,
  };
}
async function standingCheck(
  tx: Transaction, tId: string, p: QueuePayload, now: Date, content?: DeliveredContent,
): Promise<ApprovalCheck> {
  const gone: ApprovalCheck = { kind: "standing", standing: "revoked", current: false, contentMatches: false };
  if (!p.standingApprovalId || !p.templateRevisionId || !p.contactId || !p.messageId || !p.values) return gone;
  const approval = await loadApproval(tx, tId, p.standingApprovalId);
  const rev = (await tx.query<{
    channel: "email" | "sms"; purpose: "transactional" | "marketing"; subject: string | null; body: string;
    standing_approval_id: string | null; revision: number; current_revision: number;
  }>(
    `SELECT r.channel,r.purpose,r.subject,r.body,r.standing_approval_id,r.revision,t.current_revision
       FROM message_template_revisions r JOIN message_templates t ON t.tenant_id=r.tenant_id AND t.id=r.template_id
      WHERE r.tenant_id=$1 AND r.id=$2`, [tId, p.templateRevisionId])).rows[0];
  if (!approval || !rev) return gone;
  const current = rev.revision === rev.current_revision && rev.standing_approval_id === approval.id;
  const d = sendDigest(rev, p.values, p.messageId, p.contactId, p.destination ?? null);
  return { kind: "standing", standing: standing(approval, now), current, contentMatches: !content || content.contentDigest === d };
}
export async function approvalForAction(
  tx: Transaction, tId: string, actionId: string, now: Date, content?: DeliveredContent,
): Promise<ApprovalCheck | null> {
  type Row = { action_type: string; payload: QueuePayload; approval_id: string | null };
  const sql = "SELECT action_type,payload,approval_reference->>'id' AS approval_id FROM actions WHERE tenant_id=$1 AND id=$2";
  const a = (await tx.query<Row>(sql, [tId, actionId])).rows[0];
  if (!a) return null;
  if (C.queueActionKind(a.action_type)) return standingCheck(tx, tId, a.payload, now, content);
  return a.approval_id === null ? { kind: "direct" } : checkApproval(tx, tId, a.approval_id, now, content);
}
export async function listApprovals(
  tx: Transaction, tId: string, q: C.ListApprovalsQuery, now: Date, requestedBy: string | null,
): Promise<C.ApprovalPage> {
  const cursor = decodeCursor("approvals.recent", q);
  const ts = microsToTimestamp("$6");
  const pos = cursor ? `AND (a.requested_at<${ts} OR (a.requested_at=${ts} AND a.id>$7::uuid))` : "";
  const sel = SELECT.replace("x.id AS executed_action_id",
    `x.id AS executed_action_id,${timestampToMicros("a.requested_at")} AS sort_value`);
  const rows = (await tx.query<ApprovalRow & { sort_value: string }>(
    `${sel} WHERE a.tenant_id=$1 AND ($2::text IS NULL OR a.status=$2) AND ($3::uuid IS NULL OR a.requested_by=$3)
      ${pos} ORDER BY a.requested_at DESC,a.id LIMIT $4 OFFSET $5`,
    [tId, q.status ?? null, requestedBy, q.limit + 1, q.offset, ...(cursor ?? [])])).rows;
  return page(rows.map((r) => approvalRecord(r, now)), q, (i) => encodeCursor("approvals.recent", [rows[i]!.sort_value, rows[i]!.id]));
}
