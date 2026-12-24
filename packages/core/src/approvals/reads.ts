// The approvals queue (approvals.md A-11, A-12, A-17): what an approver sees. Handlers use records.ts instead.
import type * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { serviceActors } from "../actions/log.js";
import { qAll, qFirst } from "../common.js";
import { decodeCursor, encodeCursor, microsToTimestamp, timestampToMicros } from "../reads/cursor.js";
import { page } from "../reads/page.js";
import { APPROVAL_COLUMNS, APPROVAL_FROM, approvalRecord, type ApprovalRow } from "./records.js";

interface ViewRow extends ApprovalRow {
  contact_id: string | null; contact_name: string | null; sort_value: string;
  member_id: string | null; member_role: C.MemberRole | null; member_email: string | null;
}
// A plain CASE for the contact: COALESCE keeps the planner off the primary key under RLS, so it would read every contact.
const SELECT = `SELECT ${APPROVAL_COLUMNS},${timestampToMicros("a.requested_at")} AS sort_value,c.id AS contact_id,
  c.display_name AS contact_name,m.id AS member_id,m.role::text AS member_role,m.email AS member_email FROM ${APPROVAL_FROM}
  LEFT JOIN crm_contacts c ON c.tenant_id=a.tenant_id
    AND c.id=CASE WHEN r.contact_id IS NOT NULL THEN r.contact_id WHEN a.target_type='contact' THEN a.target_id END
  LEFT JOIN tenant_members m ON m.tenant_id=a.tenant_id AND m.user_id=a.requested_by`;
/** A-3, A-11: a pending request leaves the list, its pages and the count at the instant it expires. $3 null sees every requester. */
const VISIBLE = `a.tenant_id=$1 AND ($2::text IS NULL OR a.status=$2) AND ($3::uuid IS NULL OR a.requested_by=$3)
  AND ($2::text IS DISTINCT FROM 'pending' OR a.expires_at>$4::timestamptz)`;
type Services = Awaited<ReturnType<typeof serviceActors>>;
const view = (r: ViewRow, services: Services, now: Date): C.ApprovalView => ({
  ...approvalRecord(r, now), contact: r.contact_id === null ? null : { id: r.contact_id, displayName: r.contact_name },
  requester: services.get(r.requested_by)
    ?? { kind: "person", memberId: r.member_id, role: r.member_role, email: r.member_email },
});

export async function listApprovals(
  tx: Transaction, tId: string, q: C.ListApprovalsQuery, now: Date, requestedBy: string | null,
): Promise<C.ApprovalPage> {
  const cursor = decodeCursor("approvals.recent", q), ts = microsToTimestamp("$7");
  const pos = cursor ? `AND (a.requested_at<${ts} OR (a.requested_at=${ts} AND a.id>$8::uuid))` : "";
  const rows = await qAll<ViewRow>(tx, `${SELECT} WHERE ${VISIBLE} ${pos} ORDER BY a.requested_at DESC,a.id LIMIT $5 OFFSET $6`,
    [tId, q.status ?? null, requestedBy, now, q.limit + 1, q.offset, ...(cursor ?? [])]);
  const services = await serviceActors(tx, tId);
  return page(rows.map((r) => view(r, services, now)), q,
    (i) => encodeCursor("approvals.recent", [rows[i]!.sort_value, rows[i]!.id]));
}
/** A-17: counts exactly the rows `status=pending` lists. */
export async function countPendingApprovals(
  tx: Transaction, tId: string, now: Date, requestedBy: string | null,
): Promise<C.ApprovalSummary> {
  return (await qFirst<C.ApprovalSummary>(tx, `SELECT count(*)::int AS pending FROM approvals a WHERE ${VISIBLE}`,
    [tId, "pending", requestedBy, now]))!;
}
export async function getApproval(tx: Transaction, tId: string, id: string, now: Date, requestedBy: string | null) {
  const row = await qFirst<ViewRow>(tx,
    `${SELECT} WHERE a.tenant_id=$1 AND a.id=$2 AND ($3::uuid IS NULL OR a.requested_by=$3)`, [tId, id, requestedBy]);
  return row ? view(row, await serviceActors(tx, tId), now) : null;
}
