// M3c inbox reads (inbox-home.md I-1..I-3, I-8; inbound-email.md IE-24, IE-33).
import {
  NotFound, THREAD_ENTRY_LIMIT, type DeliveryFinalReason, type IntakeChannel, type IntakeStatus,
  type ListThreadsQuery, type ReplyRecord, type ReplyStatus, type ThreadDetail, type ThreadEntry,
  type ThreadId, type ThreadKind, type ThreadPage, type ThreadSummary,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { qAll, qFirst } from "../common.js";
import { usableEmail } from "../delivery/policy.js";
import { orderReplyApprovalId } from "../edge/ids.js";
import { joinedBooking, type JoinedBookingCols } from "./booking.js";
import { cursorAfter, decodeCursor, indexBy, microsToTimestamp, pageWithCursor, timestampToMicros } from "./cursor.js";

const PREVIEW_LENGTH = 140;
/** IE-24 / IE-33: inbound email is member-session only; MCP/automation leave `includeEmail` false. */
export interface InboxReadOptions { includeEmail?: boolean }
/** IE-24 slice 1: visible hub-received email (not dropped, dup, spam, linked, or rejected). */
const VISIBLE_EMAIL = (a: string) => `${a}.provider = 'resend' AND ${a}.status IN ('received','ready')
  AND ${a}.kind <> 'spam' AND ${a}.duplicate_of IS NULL AND ${a}.contact_id IS NULL
  AND (${a}.review IS NULL OR ${a}.review IN ('possible_match','unmatched'))`;
interface ReplyRow {
  id: string; tenant_id: string; contact_id: string; channel: "email"; subject: string; body: string;
  status: ReplyStatus; drafted_by: string; drafted_by_email: string | null; created_at: Date;
  approved_by: string | null; approved_by_email: string | null; approved_at: Date | null;
  discarded_at: Date | null; settled_at: Date | null; delivery_reason: DeliveryFinalReason | null;
}
const REPLY_SELECT = `SELECT r.id, r.tenant_id, r.contact_id, r.channel, r.subject, r.body, r.status,
    r.drafted_by, d.email AS drafted_by_email, r.created_at, r.approved_by, a.email AS approved_by_email,
    r.approved_at, r.discarded_at, r.settled_at, CASE WHEN r.status = 'failed' THEN m.final_reason END AS delivery_reason
  FROM inbox_replies r LEFT JOIN tenant_members d ON d.tenant_id = r.tenant_id AND d.user_id = r.drafted_by
  LEFT JOIN tenant_members a ON a.tenant_id = r.tenant_id AND a.user_id = r.approved_by
  LEFT JOIN message_deliveries m ON m.tenant_id = r.tenant_id AND m.message_id = r.id`;
const replyRecord = (r: ReplyRow): ReplyRecord => ({
  id: r.id, tenantId: r.tenant_id, contactId: r.contact_id, channel: r.channel, subject: r.subject, body: r.body,
  status: r.status, draftedBy: { userId: r.drafted_by, email: r.drafted_by_email }, createdAt: r.created_at.toISOString(),
  approvedBy: r.approved_by === null ? null : { userId: r.approved_by, email: r.approved_by_email },
  approvedAt: r.approved_at?.toISOString() ?? null, discardedAt: r.discarded_at?.toISOString() ?? null,
  settledAt: r.settled_at?.toISOString() ?? null, deliveryReason: r.delivery_reason,
});
export const loadReply = async (tx: Transaction, tenantId: string, id: string): Promise<ReplyRecord | null> => {
  const row = await qFirst<ReplyRow>(tx, `${REPLY_SELECT} WHERE r.tenant_id=$1 AND r.id=$2`, [tenantId, id]);
  return row ? replyRecord(row) : null;
};
interface ThreadRow {
  kind: ThreadKind; id: string; last_activity_at: Date;
  needs_reply: boolean; needs_review: boolean; drafts: number; sort_value: string;
}
const threads = (k: string, id: string, email: boolean) => `
  WITH requests AS (
    SELECT contact_id, max(created_at) AS last_in FROM intake_items WHERE tenant_id=$1 AND contact_id IS NOT NULL
       AND (${k}::text IS NULL OR (${k} = 'customer' AND contact_id = ${id}::uuid)) GROUP BY contact_id
  ), replies AS (
    SELECT contact_id, max(greatest(created_at, approved_at, settled_at)) AS last_out,
           max(approved_at) AS last_approved, (count(*) FILTER (WHERE status = 'draft'))::int AS drafts
      FROM inbox_replies WHERE tenant_id=$1 AND status <> 'discarded'
       AND (${k}::text IS NULL OR (${k} = 'customer' AND contact_id = ${id}::uuid)) GROUP BY contact_id
  ), threads AS (
    SELECT 'customer'::text AS kind, coalesce(q.contact_id, r.contact_id) AS id,
           greatest(q.last_in, r.last_out) AS last_activity_at,
           (q.last_in IS NOT NULL AND (r.last_approved IS NULL OR r.last_approved < q.last_in)) AS needs_reply,
           false AS needs_review, coalesce(r.drafts, 0) AS drafts
      FROM requests q FULL JOIN replies r ON r.contact_id = q.contact_id
    UNION ALL
    SELECT 'visitor', i.id, i.created_at, false, i.status = 'possible_match', 0
      FROM intake_items i WHERE i.tenant_id=$1 AND i.contact_id IS NULL
       AND (${k}::text IS NULL OR (${k} = 'visitor' AND i.id = ${id}::uuid))${email ? `
    UNION ALL
    SELECT 'sender', e.sender_key, max(e.received_at), false, true, 0
      FROM inbound_emails e WHERE e.tenant_id=$1 AND ${VISIBLE_EMAIL("e")}
       AND (${k}::text IS NULL OR (${k} = 'sender' AND e.sender_key = ${id}::uuid)) GROUP BY e.sender_key` : ""}
  ) SELECT kind, id, last_activity_at, needs_reply, needs_review, drafts,
      ${timestampToMicros("last_activity_at")} AS sort_value FROM threads`;
const THREAD_PREFIX: Record<ThreadKind, string> = { customer: "c", visitor: "v", sender: "e" };
const clip = (text: string | null) => {
  if (text === null) return null;
  const chars = Array.from(text);
  return chars.length <= PREVIEW_LENGTH ? text : `${chars.slice(0, PREVIEW_LENGTH - 1).join("")}…`;
};
const idsOf = (rows: readonly ThreadRow[], kind: ThreadKind) => rows.filter((r) => r.kind === kind).map((r) => r.id);
async function summaries(tx: Transaction, t: string, rows: readonly ThreadRow[]): Promise<ThreadSummary[]> {
  const contacts = await indexBy<{
    id: string; display_name: string | null; normalized_email: string | null; e164_phone: string | null; preview: string | null;
  }>(tx, idsOf(rows, "customer"), `SELECT c.id, c.display_name, c.normalized_email, c.e164_phone,
      (SELECT x.text FROM (SELECT i.notes AS text, i.created_at AS at, 0 AS rank, i.id FROM intake_items i
          WHERE i.tenant_id = c.tenant_id AND i.contact_id = c.id AND i.notes IS NOT NULL
        UNION ALL SELECT r.body, r.created_at, 1, r.id FROM inbox_replies r
          WHERE r.tenant_id = c.tenant_id AND r.contact_id = c.id AND r.status <> 'discarded'
      ) x ORDER BY x.at DESC, x.rank DESC, x.id DESC LIMIT 1) AS preview
    FROM crm_contacts c WHERE c.tenant_id=$1 AND c.id = ANY($2::uuid[])`, t, (r) => r.id);
  const visitors = await indexBy<{ id: string; submitted_name: string; submitted_email: string; notes: string | null }>(
    tx, idsOf(rows, "visitor"),
    "SELECT id, submitted_name, submitted_email, notes FROM intake_items WHERE tenant_id=$1 AND id = ANY($2::uuid[])", t, (r) => r.id);
  const senders = await indexBy<{ sender_key: string; from_address: string; from_name: string | null; subject: string | null }>(
    tx, idsOf(rows, "sender"),
    `SELECT DISTINCT ON (e.sender_key) e.sender_key, e.from_address, e.from_name, e.subject
       FROM inbound_emails e WHERE e.tenant_id=$1 AND e.sender_key = ANY($2::uuid[]) AND ${VISIBLE_EMAIL("e")}
      ORDER BY e.sender_key, e.received_at DESC, e.id DESC`, t, (r) => r.sender_key);
  return rows.flatMap((row): ThreadSummary | ThreadSummary[] => {
    const base = { id: `${THREAD_PREFIX[row.kind]}_${row.id}`, kind: row.kind, lastActivityAt: row.last_activity_at.toISOString(),
      needsReply: row.needs_reply, needsReview: row.needs_review, drafts: row.drafts };
    if (row.kind === "customer") {
      const c = contacts.get(row.id)!, email = usableEmail(c.normalized_email);
      return { ...base, contactId: row.id, intakeItemId: null,
        name: c.display_name ?? email ?? c.e164_phone ?? "Customer", email, preview: clip(c.preview) };
    }
    if (row.kind === "sender") {
      // Email may vanish between the scan and lookup (service role deletes); omit instead of 500.
      const s = senders.get(row.id);
      return s ? [{ ...base, contactId: null, intakeItemId: null,
        name: s.from_name ?? s.from_address, email: s.from_address, preview: clip(s.subject) }] : [];
    }
    const v = visitors.get(row.id)!;
    return { ...base, contactId: null, intakeItemId: row.id, name: v.submitted_name, email: v.submitted_email, preview: clip(v.notes) };
  });
}
export async function listThreads(
  tx: Transaction, tenantId: string, query: ListThreadsQuery, options: InboxReadOptions = {},
): Promise<ThreadPage> {
  const cursor = decodeCursor("inbox.recent", query);
  const pos = cursor ? `WHERE ${cursorAfter("last_activity_at", "desc", microsToTimestamp("$6"), "$7")}` : "";
  const rows = await qAll<ThreadRow>(tx, `SELECT * FROM (${threads("$4", "$5", options.includeEmail === true)}) t ${pos}
      ORDER BY last_activity_at DESC, id LIMIT $2 OFFSET $3`, [tenantId, query.limit + 1, query.offset, null, null, ...(cursor ?? [])]);
  // Derive paging/cursor from scanned rows so a removed sender leaves a short page, never a lost next page.
  const scanned = pageWithCursor(rows, query, "inbox.recent");
  return { ...scanned, items: await summaries(tx, tenantId, scanned.items) };
}
/** H-9: every thread that needs a reply or a review, received email included, so for member sessions only. */
export const countWaitingThreads = async (tx: Transaction, tenantId: string): Promise<number> =>
  (await qFirst<{ n: number }>(tx, `SELECT count(*)::int AS n FROM (${threads("$2", "$3", true)}) t WHERE needs_reply OR needs_review`,
    [tenantId, null, null]))!.n;
interface RequestRow extends JoinedBookingCols {
  id: string; created_at: Date; channel: IntakeChannel; status: IntakeStatus; submitted_name: string; notes: string | null;
}
const entryId = (e: ThreadEntry) => e.type === "reply" ? e.reply.id : e.id;
const detailOf = (summary: ThreadSummary, phone: string | null, entries: ThreadEntry[]): ThreadDetail => ({
  ...summary, phone, entries: entries.slice(0, THREAD_ENTRY_LIMIT).reverse(), olderEntries: entries.length > THREAD_ENTRY_LIMIT,
});
export async function getThread(
  tx: Transaction, tenantId: string, id: ThreadId, options: InboxReadOptions = {},
): Promise<ThreadDetail> {
  const kind: ThreadKind = id.startsWith("c_") ? "customer" : id.startsWith("e_") ? "sender" : "visitor";
  const key = id.slice(2), email = options.includeEmail === true;
  if (kind === "sender" && !email) throw new NotFound("Thread not found");
  const row = await qFirst<ThreadRow>(tx, threads("$2", "$3", email), [tenantId, kind, key]);
  const [summary] = row ? await summaries(tx, tenantId, [row]) : [];
  if (!summary) throw new NotFound("Thread not found");
  const limit = THREAD_ENTRY_LIMIT + 1;
  if (kind === "sender") {
    // IE-24 slice 1: metadata only (no body read here).
    const emails = await qAll<{
      id: string; received_at: Date; from_address: string; from_name: string | null; subject: string | null; status: string;
    }>(tx, `SELECT e.id, e.received_at, e.from_address, e.from_name, e.subject, e.status
         FROM inbound_emails e WHERE e.tenant_id=$1 AND e.sender_key=$2 AND ${VISIBLE_EMAIL("e")}
        ORDER BY e.received_at DESC, e.id DESC LIMIT $3`, [tenantId, key, limit]);
    if (!emails.length) throw new NotFound("Thread not found");
    return detailOf(summary, null, emails.map((e): ThreadEntry => ({ type: "email", id: e.id, at: e.received_at.toISOString(),
      fromAddress: e.from_address, fromName: e.from_name, subject: e.subject, contentPending: e.status === "received" })));
  }
  const requests = await qAll<RequestRow>(tx, `SELECT i.id, i.created_at, i.channel, i.status, i.submitted_name, i.notes,
        b.id AS booking_id, b.resource_id AS booking_resource_id, b.starts_at AS booking_starts_at, b.ends_at AS booking_ends_at
      FROM intake_items i LEFT JOIN bookings b ON b.tenant_id = i.tenant_id AND b.intake_item_id = i.id AND b.status = 'confirmed'
      WHERE i.tenant_id=$1 AND ${kind === "customer" ? "i.contact_id" : "i.id"} = $2
      ORDER BY i.created_at DESC, i.id DESC LIMIT $3`, [tenantId, key, limit]);
  const replies = kind === "visitor" ? [] : await qAll<ReplyRow>(tx,
    `${REPLY_SELECT} WHERE r.tenant_id=$1 AND r.contact_id=$2 AND r.status <> 'discarded'
      ORDER BY r.created_at DESC, r.id DESC LIMIT $3`, [tenantId, key, limit]);
  // connections.md C-33: a reply with this proposal can go only to the address its order was placed from.
  const locks = new Set(replies.length === 0 ? [] : (await qAll<{ id: string }>(tx,
    "SELECT id FROM approvals WHERE tenant_id=$1 AND id = ANY($2::uuid[])", [tenantId, replies.map((r) => orderReplyApprovalId(tenantId, r.id))]))
    .map((a) => a.id));
  const entries: ThreadEntry[] = [
    ...requests.map((r): ThreadEntry => ({ type: "request", id: r.id, at: r.created_at.toISOString(),
      channel: r.channel, status: r.status, name: r.submitted_name, notes: r.notes, booking: joinedBooking(r) })),
    ...replies.map((r): ThreadEntry => ({ type: "reply", at: r.created_at.toISOString(), reply: replyRecord(r),
      ...(locks.has(orderReplyApprovalId(tenantId, r.id)) ? { addressLocked: true } : {}) })),
    // A reply drafted in the same ms as a request answers it, so it sorts newer.
  ].sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1
    : a.type !== b.type ? (a.type === "reply" ? -1 : 1) : entryId(a) < entryId(b) ? 1 : -1);
  const phone = (await qFirst<{ phone: string | null }>(tx, kind === "customer"
    ? "SELECT e164_phone AS phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2"
    : "SELECT submitted_phone AS phone FROM intake_items WHERE tenant_id=$1 AND id=$2", [tenantId, key]))?.phone ?? null;
  return detailOf(summary, phone, entries);
}
