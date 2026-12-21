// Message template rows and reads (agents.md G-19, approvals.md A-15).
import { createHash } from "node:crypto";
import {
  Conflict, TEMPLATE_PURPOSES, TEMPLATE_REVISIONS_SHOWN, TEMPLATE_STANDING_GRANT_ACTION, TEMPLATE_VARIABLES,
  type DeliveryChannel, type DeliveryPurpose, type TemplateRevision, type TemplateState, type TemplatedKind,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { iso, qOne, qRows } from "../agents/shared.js";
import { loadApproval, standing } from "../approvals/records.js";
import { derivedId } from "../edge/ids.js";

export { renderedContent, sendDigest } from "./render.js";
export const templateIdFor = (tenantId: string, kind: TemplatedKind) => derivedId(tenantId, kind, "message-template");
export interface DigestInput {
  readonly kind: TemplatedKind; readonly channel: DeliveryChannel; readonly purpose: DeliveryPurpose;
  readonly subject: string | null; readonly body: string; readonly variables: readonly string[]; readonly timingHours: number;
}
export const templateDigest = (i: DigestInput) => createHash("sha256").update(JSON.stringify([
  "zs-template-v1", i.kind, i.channel, i.purpose, i.subject, i.body, [...i.variables].sort(), i.timingHours,
])).digest("hex");

export interface RevisionRow {
  id: string; template_id: string; revision: number; channel: DeliveryChannel; purpose: DeliveryPurpose;
  subject: string | null; body: string; variables: string[]; timing_hours: number; content_digest: string;
  standing_approval_id: string | null; created_by: string; created_at: Date;
}
export interface TemplateRow { id: string; agent_kind: TemplatedKind; current_revision: number }
export const REVISION_COLUMNS = `r.id, r.template_id, r.revision, r.channel, r.purpose, r.subject, r.body,
  r.variables, r.timing_hours, r.content_digest, r.standing_approval_id, r.created_by, r.created_at`;
const loadOne = async <T extends object>(tx: Transaction, sql: string, p: readonly unknown[], lock?: "update" | "share") =>
  (await qOne<T>(tx, `${sql}${lock ? ` FOR ${lock.toUpperCase()}` : ""}`, p)) ?? null;
export const loadTemplate = (tx: Transaction, tid: string, kind: TemplatedKind, lock?: "update" | "share") =>
  loadOne<TemplateRow>(tx, "SELECT id, agent_kind, current_revision FROM message_templates WHERE tenant_id=$1 AND agent_kind=$2",
    [tid, kind], lock);
export const loadRevision = (tx: Transaction, tid: string, id: string, lock?: "share" | "update") =>
  loadOne<RevisionRow>(tx, `SELECT ${REVISION_COLUMNS} FROM message_template_revisions r WHERE r.tenant_id=$1 AND r.id=$2`,
    [tid, id], lock);

interface StateRow extends RevisionRow {
  approval_status: "pending" | "approved" | "rejected" | "revoked" | null;
  approval_expires_at: Date | null; sends: number; pending_approval_id: string | null;
}
export async function loadTemplateState(tx: Transaction, tenantId: string, kind: TemplatedKind, now: Date): Promise<TemplateState> {
  const template = await loadTemplate(tx, tenantId, kind);
  const base = {
    agentKind: kind, templateId: templateIdFor(tenantId, kind), purpose: TEMPLATE_PURPOSES[kind],
    variables: [...TEMPLATE_VARIABLES[kind]],
  };
  if (!template) return { ...base, currentRevision: 0, revisions: [] };
  const rows = await qRows<StateRow>(tx,
    `SELECT ${REVISION_COLUMNS}, a.status AS approval_status, a.expires_at AS approval_expires_at,
            (SELECT count(*)::int FROM agent_decisions d
              WHERE d.tenant_id=r.tenant_id AND d.approval_id=r.standing_approval_id AND d.outcome='queued') AS sends,
            (SELECT p.id FROM approvals p
              WHERE p.tenant_id=r.tenant_id AND p.action_type=$4 AND p.target_type='message_template_revision'
                AND p.target_id=r.id AND p.status='pending' AND p.expires_at>$5
              ORDER BY p.requested_at DESC, p.id LIMIT 1) AS pending_approval_id
       FROM message_template_revisions r LEFT JOIN approvals a ON a.tenant_id=r.tenant_id AND a.id=r.standing_approval_id
      WHERE r.tenant_id=$1 AND r.template_id=$2 ORDER BY r.revision DESC LIMIT $3`,
    [tenantId, template.id, TEMPLATE_REVISIONS_SHOWN, TEMPLATE_STANDING_GRANT_ACTION, now]);
  return {
    ...base, currentRevision: template.current_revision,
    revisions: rows.map((row): TemplateRevision => {
      const current = row.revision === template.current_revision;
      const stands = row.standing_approval_id && row.approval_status && row.approval_expires_at
        ? { approvalId: row.standing_approval_id,
            standing: standing({ status: row.approval_status, expires_at: row.approval_expires_at }, now),
            expiresAt: iso(row.approval_expires_at)!, sends: row.sends } : null;
      return {
        id: row.id, revision: row.revision, channel: row.channel, purpose: row.purpose, subject: row.subject, body: row.body,
        variables: row.variables, timingHours: row.timing_hours, contentDigest: row.content_digest,
        createdBy: row.created_by, createdAt: row.created_at.toISOString(), current, standing: stands,
        pendingApprovalId: row.pending_approval_id, approved: current && stands?.standing === "approved",
      };
    }),
  };
}

export const currentRevision = async (tx: Transaction, tenantId: string, kind: TemplatedKind) =>
  (await qOne<RevisionRow>(tx, `SELECT ${REVISION_COLUMNS} FROM message_templates t
     JOIN message_template_revisions r ON r.tenant_id=t.tenant_id AND r.template_id=t.id AND r.revision=t.current_revision
    WHERE t.tenant_id=$1 AND t.agent_kind=$2`, [tenantId, kind])) ?? null;

interface GrantPayload { templateId?: unknown; revision?: unknown; contentDigest?: unknown }
export async function usableStandingApproval(tx: Transaction, tenantId: string, rev: RevisionRow, now: Date) {
  if (!rev.standing_approval_id) return null;
  const a = await loadApproval(tx, tenantId, rev.standing_approval_id);
  const g = (a?.payload ?? {}) as GrantPayload;
  return a && standing(a, now) === "approved" && g.contentDigest === rev.content_digest ? a.id : null;
}

/** A-15: lock order approval -> template -> revision FOR SHARE; clock read after locks. */
export async function requireStandingApproval(
  tx: Transaction, tenantId: string, kind: TemplatedKind, input: { approvalId: string; revisionId: string }, now: () => Date,
): Promise<RevisionRow> {
  const notApproved = () => new Conflict("The template is not approved for sending", { reason: "template_not_approved" });
  const a = await loadApproval(tx, tenantId, input.approvalId, "share");
  const t = await loadTemplate(tx, tenantId, kind, "share");
  const r = await loadRevision(tx, tenantId, input.revisionId, "share");
  if (!a || !t || !r) throw notApproved();
  const g = (a.payload ?? {}) as GrantPayload;
  if (standing(a, now()) !== "approved" || a.action_type !== TEMPLATE_STANDING_GRANT_ACTION ||
      a.target_type !== "message_template_revision" || a.target_id !== r.id || g.contentDigest !== r.content_digest ||
      g.templateId !== t.id || g.revision !== r.revision || r.template_id !== t.id ||
      r.revision !== t.current_revision || r.standing_approval_id !== a.id) throw notApproved();
  return r;
}
