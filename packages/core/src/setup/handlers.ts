// Industry templates (IT-4..IT-6, IT-11, IT-12) and booking page edit (P-24).
import {
  actionCommandSchema, applyTemplatePayloadSchema, BOOKING_PAGE_SET_PUBLISHED_ACTION, BOOKING_PAGE_UPDATE_ACTION,
  Conflict, GENERAL_TEMPLATE_ID, INDUSTRY_TEMPLATE_IDS, INDUSTRY_TEMPLATES, industryTemplatePreview, NotFound, parseTemplateDraft,
  TEMPLATE_APPLIED_EVENT, TEMPLATE_APPLY_ACTION, templateApplyKey, updateBookingPageCommandSchema, uuidSchema,
  ValidationFailed, weeklyFromHours, type AppliedSetup, type BookingPagePublished, type BookingPageUpdated, type IndustryTemplateId,
  type JsonValue, type SetupRead, type Target, type TemplateApplied,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { z } from "zod";
import type { ActionHandler } from "../actions/dispatch.js";
import { expectRevision, lockProfile, saveProfile } from "../business/profile.js";
import { qFirst, qHit } from "../common.js";
import { clockInstant, parseOrFail, tenantVisible } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { templateDigest, templateIdFor } from "../templates/store.js";

export const [TENANT_SETUP_TARGET, BOOKING_PAGE_TARGET] = ["tenant_setup", "booking_page"] as const;
interface SetupRow {
  template_id: IndustryTemplateId; template_version: number; action_id: string; pipeline_id: string;
  resource_id: string; booking_page_id: string; applied_at: Date; page_title: string; published: boolean;
}
export interface StoredSetup { readonly setup: AppliedSetup; readonly actionId: string; }
export async function loadSetup(
  tx: Transaction, tenantId: string, pageUrl: (pageId: string) => string | null = () => null,
): Promise<StoredSetup | null> {
  const r = await qFirst<SetupRow>(tx,
    `SELECT s.template_id,s.template_version,s.action_id,s.pipeline_id,s.resource_id,s.booking_page_id,s.applied_at,
            p.title AS page_title,p.published
       FROM tenant_setups s JOIN booking_pages p ON p.tenant_id=s.tenant_id AND p.id=s.booking_page_id WHERE s.tenant_id=$1`, [tenantId]);
  return r ? { actionId: r.action_id, setup: {
    templateId: r.template_id, templateVersion: r.template_version, appliedAt: r.applied_at.toISOString(),
    pipelineId: r.pipeline_id, resourceId: r.resource_id, bookingPageId: r.booking_page_id,
    bookingPageTitle: r.page_title, bookingUrl: pageUrl(r.booking_page_id), published: r.published,
  } } : null;
}
export const storedApply = async (tx: Transaction, tenantId: string, actionId: string) =>
  await qFirst<{ payload: JsonValue; result: JsonValue }>(tx,
    "SELECT payload, result FROM actions WHERE tenant_id=$1 AND id=$2", [tenantId, actionId]) ?? { payload: null, result: null };
/** IT-6: `general` is listed on request only, because older dashboards refuse an id they do not know. */
export async function readSetup(
  tx: Transaction, tenantId: string, pageUrl?: (pageId: string) => string | null, general = false,
): Promise<SetupRead> {
  const [stored, profile] = [await loadSetup(tx, tenantId, pageUrl),
    await qFirst<{ time_zone: string | null }>(tx, "SELECT time_zone FROM business_profiles WHERE tenant_id=$1", [tenantId])];
  return { applied: stored?.setup ?? null, timeZone: profile?.time_zone ?? null,
    templates: INDUSTRY_TEMPLATE_IDS.filter((id) => general || id !== GENERAL_TEMPLATE_ID)
      .map((id) => industryTemplatePreview(INDUSTRY_TEMPLATES[id])) };
}

const applySchema = actionCommandSchema.extend({ actionType: z.literal(TEMPLATE_APPLY_ACTION), payload: applyTemplatePayloadSchema });
const publishSchema = actionCommandSchema.extend({
  actionType: z.literal(BOOKING_PAGE_SET_PUBLISHED_ACTION), payload: z.strictObject({ pageId: uuidSchema, published: z.boolean() }),
});
/** PostgreSQL timezone check; `insensitive` matches business profile updates. */
export const zoneKnown = async (tx: Transaction, name: string, insensitive = false): Promise<boolean> =>
  (await tx.query(`SELECT 1 FROM pg_catalog.pg_timezone_names WHERE ${insensitive ? "lower(name) = lower($1)" : "name = $1"}`,
    [name])).rowCount === 1;
const pageHandler = (
  fn: (ctx: Parameters<ActionHandler["handle"]>[0]) => Promise<BookingPagePublished | BookingPageUpdated>,
): ActionHandler => ({
  async resolveTarget(tx, target: Target) {
    if (target.type !== BOOKING_PAGE_TARGET) throw new ValidationFailed("A page action requires a booking_page target");
    if (!(await qHit(tx, "SELECT 1 FROM booking_pages WHERE tenant_id=$1 AND id=$2", [target.tenantId, target.id])))
      throw new NotFound("No such booking page");
    return { tenantId: target.tenantId, type: BOOKING_PAGE_TARGET, id: target.id };
  },
  async handle(ctx) {
    await requireMember(ctx.tx, ctx.binding.tenantId, ctx.binding.actorId, "business");
    return { result: (await fn(ctx)) as unknown as JsonValue };
  },
});
// IT-4, IT-5: insert-only setup apply in <= 10 queries.
export const applyTemplateHandler: ActionHandler = {
  async resolveTarget(tx, t) {
    if (t.type !== TENANT_SETUP_TARGET) throw new ValidationFailed("A template apply requires a tenant_setup target");
    return t.id === t.tenantId && await tenantVisible(tx, t.tenantId)
      ? { tenantId: t.tenantId, type: TENANT_SETUP_TARGET, id: t.id } : null;
  },
  async handle({ tx, command, binding, now, generateId, actionId }) {
    const tid = binding.tenantId;
    const { memberId } = await requireMember(tx, tid, binding.actorId, "business");
    const { payload } = parseOrFail(applySchema, command), { facts, timeZone } = payload;
    if (!actionId) throw new ValidationFailed("The dispatcher did not offer an action ID");
    if (command.idempotencyKey !== templateApplyKey(payload.templateId))
      throw new ValidationFailed("A template apply uses the server's template key");
    // IT-12: lock, then read the setup row in a later statement, then compare the revision. So a request that
    // waited for another apply hears about the setup, not about the revision that apply raised.
    const cur = await lockProfile(tx, tid);
    const pre = (await qFirst<{ zone: boolean; applied: boolean }>(tx,
      `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name=$2) AS zone,
              EXISTS (SELECT 1 FROM tenant_setups WHERE tenant_id=$1) AS applied`, [tid, timeZone]))!;
    if (!pre.zone) throw new ValidationFailed("Unknown time zone");
    if (pre.applied) throw new Conflict("A template is already applied", { reason: "template_already_applied" });
    if (facts) expectRevision(cur, facts.expectedRevision);
    const [tpl, at] = [INDUSTRY_TEMPLATES[payload.templateId], clockInstant(now)];
    const id = { action: actionId(), pipeline: generateId(), resource: generateId(), page: generateId(),
      stages: tpl.pipeline.stages.map(() => generateId()) };
    if (facts) {
      const { expectedRevision: _, ...confirmed } = facts;
      await saveProfile(tx, { tenantId: tid, actorId: binding.actorId, memberId, at, cur, changes: { ...confirmed, timeZone } });
    } else if (!(await qHit(tx, `UPDATE business_profiles SET time_zone=$2, revision=revision+1, updated_by=$3, updated_at=$4
      WHERE tenant_id=$1 RETURNING tenant_id`, [tid, timeZone, binding.actorId, at])))
      throw new NotFound("The business profile is missing");
    const stages = tpl.pipeline.stages.map((s, pos) => ({ id: id.stages[pos], name: s.name, position: pos, outcome: s.outcome }));
    await tx.query(
      `WITH p AS (INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3) RETURNING tenant_id,id)
       INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome)
       SELECT p.tenant_id,s.id,p.id,s.name,s.position,s.outcome
         FROM p, jsonb_to_recordset($4::jsonb) AS s(id uuid,name text,position integer,outcome text)`,
      [tid, id.pipeline, tpl.pipeline.name, JSON.stringify(stages)]);
    const r = tpl.resource;
    await tx.query(
      `INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,
         slot_step_minutes,buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
       VALUES ($1,$2,$3,$4,$5::jsonb,'[]'::jsonb,$6,$7,$8,$9,$10,$11)`,
      [tid, id.resource, r.name, timeZone, JSON.stringify(facts ? weeklyFromHours(facts.hours) : r.weekly), r.slotLengthMinutes,
        r.slotStepMinutes, r.bufferBeforeMinutes, r.bufferAfterMinutes, r.minimumNoticeMinutes, r.bookingHorizonMinutes]);
    await tx.query(
      `WITH page AS (INSERT INTO booking_pages (tenant_id,id,title,description,published,disclosure_version,disclosure_text,created_at)
         VALUES ($1,$2,$3,$4,false,'v1',$5,$6) RETURNING tenant_id,id)
       INSERT INTO booking_page_resources (tenant_id,page_id,resource_id,position) SELECT tenant_id,id,$7,0 FROM page`,
      [tid, id.page, tpl.bookingPage.title, tpl.bookingPage.description, tpl.bookingPage.disclosureText, at, id.resource]);
    await tx.query(`INSERT INTO tenant_setups (tenant_id,template_id,template_version,action_id,pipeline_id,resource_id,
      booking_page_id,applied_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [tid, tpl.id, tpl.version, id.action, id.pipeline, id.resource, id.page, at]);
    const messages = tpl.messages.map(({ agentKind, ...draft }) => {
      const c = parseTemplateDraft(agentKind, draft);
      return { template_id: templateIdFor(tid, agentKind), revision_id: generateId(), agent_kind: agentKind,
        channel: c.channel, purpose: c.purpose, subject: c.subject, body: c.body, variables: c.variables,
        timing_hours: c.timingHours, content_digest: templateDigest({ kind: agentKind, ...c }) };
    });
    const created = messages.length === 0 ? [] : (await tx.query<{ template_id: string }>(
      `WITH m AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS m(template_id uuid,revision_id uuid,
         agent_kind text,channel text,purpose text,subject text,body text,variables text[],timing_hours integer,content_digest text)),
       t AS (INSERT INTO message_templates (tenant_id,id,agent_kind,current_revision,created_at)
         SELECT $1,m.template_id,m.agent_kind,1,$3 FROM m ON CONFLICT DO NOTHING RETURNING id)
       INSERT INTO message_template_revisions (tenant_id,id,template_id,revision,channel,purpose,subject,body,
         variables,timing_hours,content_digest,created_by,created_at)
       SELECT $1,m.revision_id,m.template_id,1,m.channel,m.purpose,m.subject,m.body,m.variables,
         m.timing_hours,m.content_digest,$4,$3 FROM m JOIN t ON t.id=m.template_id RETURNING template_id`,
      [tid, JSON.stringify(messages), at, binding.actorId])).rows;
    const createdIds = new Set(created.map((row) => row.template_id));
    const result: TemplateApplied = { templateId: tpl.id, templateVersion: tpl.version, timeZone, appliedAt: at,
      pipelineId: id.pipeline, stageIds: id.stages, resourceId: id.resource, bookingPageId: id.page,
      messageTemplateIds: messages.map((m) => m.template_id).filter((mid) => createdIds.has(mid)) };
    return { result: result as unknown as JsonValue,
      event: { type: TEMPLATE_APPLIED_EVENT, payload: { actionId: id.action, ...result } as unknown as JsonValue } };
  },
};
export const setBookingPagePublishedHandler = pageHandler(async ({ tx, command, binding }) => {
  const { payload, target } = parseOrFail(publishSchema, command);
  if (payload.pageId !== target.id) throw new ValidationFailed("The page and the target differ");
  const changed = await qHit(tx,
    "UPDATE booking_pages SET published=$3 WHERE tenant_id=$1 AND id=$2 AND published IS DISTINCT FROM $3",
    [binding.tenantId, payload.pageId, payload.published]);
  return { pageId: payload.pageId, published: payload.published, changed };
});
export const updateBookingPageHandler = pageHandler(async ({ tx, command, binding }) => {
  const { payload } = parseOrFail(updateBookingPageCommandSchema, command);
  const cur = await qFirst<{ title: string; description: string | null }>(tx,
    "SELECT title, description FROM booking_pages WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [binding.tenantId, payload.pageId]);
  if (!cur) throw new NotFound("No such booking page");
  const [title, description] = [payload.changes.title ?? cur.title,
    "description" in payload.changes ? payload.changes.description ?? null : cur.description];
  const changed = title !== cur.title || description !== cur.description;
  if (changed) await tx.query("UPDATE booking_pages SET title=$3, description=$4 WHERE tenant_id=$1 AND id=$2",
    [binding.tenantId, payload.pageId, title, description]);
  return { pageId: payload.pageId, title, description, changed };
});
export const setupHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TEMPLATE_APPLY_ACTION]: applyTemplateHandler,
  [BOOKING_PAGE_SET_PUBLISHED_ACTION]: setBookingPagePublishedHandler,
  [BOOKING_PAGE_UPDATE_ACTION]: updateBookingPageHandler,
});
