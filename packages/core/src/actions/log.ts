// B05 redacted owner action log: payload is never read; result exposes only allowlisted words and IDs.
import * as C from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { agentActorId } from "../agents/controls.js";
import { seatActorId } from "../agents/principals.js";
import { standing } from "../approvals/records.js";
import { qAll, qFirst } from "../common.js";
import { derivedId } from "../edge/ids.js";
import { outreachOperatorActorId } from "../edge/outreach-session.js";
import { decodeCursor, encodeCursor, microsToTimestamp, timestampToMicros } from "../reads/cursor.js";
import { page } from "../reads/page.js";

const SYSTEM_ID_PARTS: ReadonlyArray<readonly [C.SystemActor, string]> = [
  ["public_intake", "public-intake"], ["unsubscribe", "public-unsubscribe"], ["inbound_sms", "inbound-sms"],
  ["sms_status", "sms-status"], ["email_feedback", "email-feedback"], ["voice", "twilio-voice"],
  ["enrichment", "enrichment"], ["outreach", "outreach"], ["transcription", "transcription-worker"],
  ["document_intake", "document-intake-worker"], ["images", "image-worker"],
];
type ServiceActor = Exclude<C.ActionActor, { kind: "person" }>;
export async function serviceActors(tx: Transaction, tenantId: string): Promise<Map<string, ServiceActor>> {
  const actors = new Map<string, ServiceActor>();
  for (const agent of C.AGENT_KINDS) actors.set(agentActorId(tenantId, agent), { kind: "agent", agent });
  for (const seat of C.SEATS) actors.set(seatActorId(tenantId, seat), { kind: "seat", seat });
  for (const [name, part] of SYSTEM_ID_PARTS) actors.set(derivedId(tenantId, part, "actor"), { kind: "system", name });
  actors.set(outreachOperatorActorId(tenantId), { kind: "system", name: "outreach" });
  for (const t of await qAll<{ id: string }>(tx, "SELECT id FROM automation_tokens WHERE tenant_id=$1", [tenantId]))
    actors.set(derivedId(tenantId, "activepieces", t.id, "actor"), { kind: "system", name: "automation" });
  return actors;
}
interface ActionLogRow {
  id: string; actor_id: string; action_type: string; target_type: string; target_id: string;
  approval_id: string | null; approval_status: C.ApprovalStatus | null; approval_expires_at: Date | null;
  result_outcome: string | null; result_status: string | null; result_notice: string | null; result_changed: boolean | null;
  member_id: string | null; member_role: C.MemberRole | null; created_at: Date; sort_value: string;
}
export const OUTCOMES: ReadonlySet<string> = new Set([
  "queued", "sent", "delivered", "undelivered", "failed", "dead", "completed", "applied", "discarded",
  "confirmed", "cancelled", "approved", "rejected", "revoked", "expired", "published", "connected",
  "disconnected", "active", "invited", "granted", "denied", "skipped", "drafted", "requested", "no_show",
  ...C.transcriptionStatusSchema.options, ...C.documentIntakeStatusSchema.options, ...C.deliveryStatusSchema.options,
  ...C.replyStatusSchema.options, ...C.approvalStatusSchema.options, ...C.connectionStatusSchema.options,
  ...C.followUpRunStatusSchema.options, ...C.intakeStatusSchema.options, ...C.webhookDeliveryStatusSchema.options,
  ...C.topUpStatusSchema.options, ...C.BROWSER_RUN_STATUSES, ...C.ENRICHMENT_STATUSES, ...C.IMAGE_STATUSES,
  ...C.OUTREACH_CAMPAIGN_STATUSES, ...C.OUTREACH_PROSPECT_STATUSES, ...C.agentTaskStatusSchema.options,
].filter((word) => C.ACTION_OUTCOME_PATTERN.test(word)));
const UUID_TEXT = "'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'";
const txt = (f: string) => `CASE WHEN jsonb_typeof(x.result->'${f}')='string' THEN left(x.result->>'${f}',41) END`;
const rid = (p: string) => `CASE WHEN jsonb_typeof(${p})='string' AND (${p}#>>'{}')~${UUID_TEXT} THEN (${p}#>>'{}') END`;
const QTYPES = Object.values(C.QUEUE_ACTIONS).map((t) => `'${t}'`).join(",");
const SELECT = `SELECT x.id,x.actor_id,x.action_type,x.target->>'type' AS target_type,
  COALESCE(CASE x.target->>'type' WHEN 'contact' THEN ${rid("x.result->'contact'->'id'")}
    WHEN 'media_asset' THEN ${rid("x.result->'id'")} END,x.target->>'id') AS target_id,
  ap.id AS approval_id,ap.status AS approval_status,ap.expires_at AS approval_expires_at,
  ${txt("outcome")} AS result_outcome,${txt("status")} AS result_status,
  COALESCE(${txt("notice")},${txt("customerNotice")}) AS result_notice,
  CASE WHEN jsonb_typeof(x.result->'changed')='boolean' THEN (x.result->>'changed')::boolean
       WHEN jsonb_typeof(x.result->'applied')='boolean' THEN (x.result->>'applied')::boolean END AS result_changed,
  m.id AS member_id,m.role::text AS member_role,x.created_at,${timestampToMicros("x.created_at")} AS sort_value
  FROM actions x
  LEFT JOIN approvals ap ON ap.tenant_id=x.tenant_id AND ap.id=(CASE WHEN x.action_type IN (${QTYPES})
    THEN ${rid("x.result->'approvalId'")} ELSE ${rid("x.approval_reference->'id'")} END)::uuid
  LEFT JOIN tenant_members m ON m.tenant_id=x.tenant_id AND m.user_id=x.actor_id`;
const outcomeOf = (r: Pick<ActionLogRow, "result_outcome" | "result_status" | "result_notice" | "result_changed">) => {
  for (const w of [r.result_outcome, r.result_status]) if (w !== null && OUTCOMES.has(w)) return w;
  return r.result_notice === "queued" ? "queued"
    : r.result_notice === "already_cancelled" || r.result_changed === false ? "no_change"
      : r.result_notice !== null ? "skipped" : "done";
};
export const actionLogEntry = (
  row: Omit<ActionLogRow, "sort_value">, services: ReadonlyMap<string, ServiceActor>, now: Date,
): C.ActionLogEntry => C.actionLogEntrySchema.parse({
  id: row.id, actionType: row.action_type,
  actor: services.get(row.actor_id) ?? { kind: "person", memberId: row.member_id, role: row.member_role },
  target: { type: row.target_type, id: row.target_id },
  approval: row.approval_id && row.approval_status && row.approval_expires_at
    ? { id: row.approval_id, status: standing({ status: row.approval_status, expires_at: row.approval_expires_at }, now) } : null,
  outcome: outcomeOf(row), createdAt: row.created_at.toISOString(),
});
export async function listActionLog(
  tx: Transaction, tenantId: string, query: C.ListActionsQuery, now: Date,
): Promise<C.ActionLogPage> {
  const cursor = decodeCursor("actions.recent", query);
  const pos = cursor ? `AND (x.created_at,x.id)<(${microsToTimestamp("$4")},$5::uuid)` : "";
  const rows = await qAll<ActionLogRow>(tx,
    `${SELECT} WHERE x.tenant_id=$1 ${pos} ORDER BY x.created_at DESC,x.id DESC LIMIT $2 OFFSET $3`,
    [tenantId, query.limit + 1, query.offset, ...(cursor ?? [])]);
  const services = await serviceActors(tx, tenantId);
  return page(rows.map((r) => actionLogEntry(r, services, now)), query,
    (i) => encodeCursor("actions.recent", [rows[i]!.sort_value, rows[i]!.id]));
}
/**
 * data-export.md EX-6: the IDs of one page, by the primary key ($1 tenant, $2 after, $3 until, $4 limit). The joins then touch
 * these rows only; with the limit after the joins, every page read and sorted all rows of the tenant.
 */
export const idPage = (table: string, madeAt = "created_at") =>
  `SELECT p.id FROM ${table} p WHERE p.tenant_id=$1 AND ($2::uuid IS NULL OR p.id>$2) AND p.${madeAt}<=$3 ORDER BY p.id LIMIT $4`;
/** data-export.md EX-2, EX-6: the same redacted entries in ID order, up to an instant; the export names actors itself. */
export async function actionLogAfter(
  tx: Transaction, tenantId: string, page: { readonly after: string | null; readonly until: Date; readonly limit: number },
  services: ReadonlyMap<string, ServiceActor>, now: Date,
): Promise<{ actorId: string; entry: C.ActionLogEntry }[]> {
  const rows = await qAll<ActionLogRow>(tx,
    `${SELECT} WHERE x.tenant_id=$1 AND x.id IN (${idPage("actions")}) ORDER BY x.id`,
    [tenantId, page.after, page.until, page.limit]);
  return rows.map((r) => ({ actorId: r.actor_id, entry: actionLogEntry(r, services, now) }));
}
export async function getActionReceipt(tx: Transaction, tenantId: string, actionId: string, now: Date) {
  const row = await qFirst<ActionLogRow>(tx, `${SELECT} WHERE x.tenant_id=$1 AND x.id=$2`, [tenantId, actionId]);
  return row ? actionLogEntry(row, await serviceActors(tx, tenantId), now) : null;
}
