// Template actions (agents.md G-19, approvals.md A-15). Lock order: approvals -> template -> revision.
import {
  Conflict, TEMPLATE_REVISION_CREATE_ACTION, TEMPLATE_STANDING_GRANT_ACTION, TenantDenied, ValidationFailed,
  parseTemplateDraft, templateRevisionCreateCommandSchema, templateStandingGrantCommandSchema, type Target,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import { isUnique, qOne, qRows, resolveOfType, staleRevision } from "../agents/shared.js";
import { standing } from "../approvals/records.js";
import { parseOrFail } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { loadRevision, loadTemplate, loadTemplateState, templateDigest, templateIdFor } from "./store.js";

const templateStale = (rev: number) => staleRevision(rev, "The template changed");

export const templateHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TEMPLATE_REVISION_CREATE_ACTION]: {
    resolveTarget: resolveOfType("message_template", "Template revision actions require a message_template target"),
    async handle({ tx, command, binding, clock }) {
      const tid = binding.tenantId;
      await requireMember(tx, tid, binding.actorId, "agents");
      const { payload: p } = parseOrFail(templateRevisionCreateCommandSchema, command);
      const kind = p.agentKind;
      if (p.templateId !== templateIdFor(tid, kind)) throw new ValidationFailed("The template ID does not belong to this kind");
      const d = parseTemplateDraft(kind, { channel: p.channel, subject: p.subject, body: p.body, timingHours: p.timingHours });
      const digest = templateDigest({ kind, channel: d.channel, purpose: d.purpose, subject: d.subject,
        body: d.body, variables: d.variables, timingHours: d.timingHours });
      const seen = await loadTemplate(tx, tid, kind);
      const prev = seen ? (await qOne<{ id: string }>(tx,
        "SELECT id FROM message_template_revisions WHERE tenant_id=$1 AND template_id=$2 AND revision=$3",
        [tid, seen.id, seen.current_revision]))?.id ?? null : null;
      const grants = prev ? (await qRows<{ id: string }>(tx,
        `SELECT id FROM approvals WHERE tenant_id=$1 AND action_type=$2 AND target_type='message_template_revision'
            AND target_id=$3 AND status IN ('pending','approved') ORDER BY id FOR UPDATE`,
        [tid, TEMPLATE_STANDING_GRANT_ACTION, prev])).map((r) => r.id) : [];
      const tpl = await loadTemplate(tx, tid, kind, "update");
      const cur = tpl?.current_revision ?? 0;
      if (cur !== p.expectedRevision || cur !== (seen?.current_revision ?? 0)) throw templateStale(cur);
      const now = clock();
      if (grants.length) await tx.query(
        `UPDATE approvals SET status='revoked', revoked_by=$3, revoked_at=$4, revoke_note='superseded'
          WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [tid, grants, binding.actorId, now]);
      const rev = cur + 1;
      if (!tpl && (await tx.query("INSERT INTO message_templates (tenant_id, id, agent_kind, current_revision, created_at)" +
        " VALUES ($1,$2,$3,1,$4) ON CONFLICT DO NOTHING", [tid, p.templateId, kind, now])).rowCount === 0)
        throw templateStale((await loadTemplate(tx, tid, kind))?.current_revision ?? 0);
      await tx.query(`INSERT INTO message_template_revisions (tenant_id, id, template_id, revision, channel, purpose, subject, body,
        variables, timing_hours, content_digest, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [tid, p.revisionId, p.templateId, rev, d.channel, d.purpose, d.subject, d.body,
        d.variables, d.timingHours, digest, binding.actorId, now]);
      if (tpl) await tx.query("UPDATE message_templates SET current_revision=$3 WHERE tenant_id=$1 AND id=$2",
        [tid, p.templateId, rev]);
      return { result: await loadTemplateState(tx, tid, kind, now),
        event: { type: "template.revision.created",
          payload: { templateId: p.templateId, revisionId: p.revisionId, revision: rev, agentKind: kind, contentDigest: digest } } };
    },
    mapError: (err) => isUnique(err, "message_template_revisions_pkey")
      ? new Conflict("The revision ID is already in use", { reason: "id_in_use" }) : undefined,
  },
  [TEMPLATE_STANDING_GRANT_ACTION]: {
    async resolveTarget(tx, t): Promise<Target | null> {
      if (t.type !== "message_template_revision")
        throw new ValidationFailed("Template grants require a message_template_revision target");
      return (await loadRevision(tx, t.tenantId, t.id)) ? { tenantId: t.tenantId, type: "message_template_revision", id: t.id } : null;
    },
    async handle({ tx, command, binding, clock }) {
      const tid = binding.tenantId;
      await requireMember(tx, tid, binding.actorId, "agents");
      const { payload: p } = parseOrFail(templateStandingGrantCommandSchema, command);
      const approvalId = command.approvalReference.id;
      const tpl = await qOne<{ id: string; agent_kind: string; current_revision: number }>(tx,
        "SELECT id, agent_kind, current_revision FROM message_templates WHERE tenant_id=$1 AND id=$2 FOR SHARE", [tid, p.templateId]);
      const rev = await loadRevision(tx, tid, command.target.id, "update");
      if (!tpl || !rev || rev.template_id !== tpl.id) throw new TenantDenied();
      if (rev.revision !== p.revision || rev.content_digest !== p.contentDigest)
        throw new Conflict("The template changed since it was approved", { reason: "template_changed" });
      if (rev.revision !== tpl.current_revision)
        throw new Conflict("The revision is no longer the template's current one", { reason: "template_superseded" });
      if (rev.standing_approval_id && rev.standing_approval_id !== approvalId) {
        const rec = await qOne<{ status: "pending" | "approved" | "rejected" | "revoked"; expires_at: Date }>(tx,
          "SELECT status, expires_at FROM approvals WHERE tenant_id=$1 AND id=$2", [tid, rev.standing_approval_id]);
        if (rec && standing(rec, clock()) === "approved")
          throw new Conflict("The revision already has a standing approval", { reason: "standing_approval_active" });
      }
      await tx.query("UPDATE message_template_revisions SET standing_approval_id=$3 WHERE tenant_id=$1 AND id=$2",
        [tid, rev.id, approvalId]);
      const result = { templateId: tpl.id, revisionId: rev.id, revision: rev.revision,
        contentDigest: rev.content_digest, standingApprovalId: approvalId };
      return { result, event: { type: "template.standing.granted", payload: result } };
    },
  },
});
