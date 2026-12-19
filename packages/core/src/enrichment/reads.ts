// Enrichment reads (enrichment.md E-14, E-17). Runtime role; RLS enforces tenant isolation.
import {
  ENRICHMENT_PROPOSALS_LIMIT, type ContactEnrichment, type EnrichmentField,
  type EnrichmentProposal, type EnrichmentRequestRecord,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { has } from "../billing/shared.js";
import {
  FIELD_COLUMNS, loadProfile, loadRequest, profileRecord, REQUEST_COLUMNS, requestRecord,
  RESULT_COLUMNS, resultRecord, type RequestRow, type ResultRow,
} from "./rules.js";

export async function getEnrichmentRequest(tx: Transaction, tenantId: string, id: string): Promise<EnrichmentRequestRecord | null> {
  const row = await loadRequest(tx, tenantId, id);
  return row ? requestRecord(row) : null;
}

export async function getContactEnrichment(
  tx: Transaction, tenantId: string, contactId: string, now: Date,
): Promise<ContactEnrichment | null> {
  if (!(await has(tx, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, contactId]))) return null;
  const profile = await loadProfile(tx, tenantId, contactId);
  const requests = (await tx.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM enrichment_requests WHERE tenant_id=$1 AND contact_id=$2 ORDER BY created_at DESC, id LIMIT 50`,
    [tenantId, contactId])).rows;
  const results = (await tx.query<ResultRow>(
    `SELECT ${RESULT_COLUMNS} FROM enrichment_results WHERE tenant_id=$1 AND contact_id=$2 AND expires_at > $3
      ORDER BY fetched_at DESC, field`, [tenantId, contactId, now])).rows;
  return { profile: profile ? profileRecord(profile) : null, requests: requests.map(requestRecord), results: results.map(resultRecord) };
}

interface ProposalRow {
  approval_id: string; status: "pending" | "approved"; contact_id: string; display_name: string | null;
  result_id: string; field: EnrichmentField; value: string; provider: string; treg_call_id: string;
  fetched_at: Date; requested_at: Date; expires_at: Date; current_value: string | null;
}
const CURRENT_VALUE = `CASE r.field ${Object.entries(FIELD_COLUMNS)
  .map(([f, { column }]) => `WHEN '${f}' THEN p.${column}::text`).join(" ")} END`;

/** E-14: unexpired pending approvals, plus caller's own approved-but-unapplied ones for retry (A-6, A-7). */
export async function listEnrichmentProposals(
  tx: Transaction, tenantId: string, actorId: string, now: Date,
): Promise<EnrichmentProposal[]> {
  const rows = (await tx.query<ProposalRow>(
    `SELECT a.id AS approval_id, a.status, r.contact_id, c.display_name, r.id AS result_id, r.field, r.value,
            r.provider, r.treg_call_id, r.fetched_at, a.requested_at, LEAST(a.expires_at, r.expires_at) AS expires_at,
            ${CURRENT_VALUE} AS current_value
       FROM approvals a
       JOIN enrichment_results r ON r.tenant_id=a.tenant_id AND r.approval_id=a.id
       JOIN crm_contacts c ON c.tenant_id=r.tenant_id AND c.id=r.contact_id
       LEFT JOIN crm_contact_profile p ON p.tenant_id=r.tenant_id AND p.contact_id=r.contact_id
      WHERE a.tenant_id=$1 AND a.action_type='contact.profile.apply'
        AND (a.status='pending' OR (a.status='approved' AND a.decided_by=$4 AND NOT EXISTS (
              SELECT 1 FROM actions x WHERE x.tenant_id=a.tenant_id AND x.approval_reference IS NOT NULL
                 AND ((x.approval_reference->>'id')::uuid)=a.id)))
        AND a.expires_at > $2 AND r.expires_at > $2
      ORDER BY a.requested_at, c.display_name, r.contact_id, r.field LIMIT $3`,
    [tenantId, now, ENRICHMENT_PROPOSALS_LIMIT, actorId])).rows;
  return rows.map((r) => ({
    approvalId: r.approval_id, status: r.status, contactId: r.contact_id, contactName: r.display_name,
    resultId: r.result_id, field: r.field, currentValue: r.current_value, proposedValue: r.value,
    provider: r.provider, callId: r.treg_call_id, fetchedAt: r.fetched_at.toISOString(),
    requestedAt: r.requested_at.toISOString(), expiresAt: r.expires_at.toISOString(),
  }));
}
