// OS-3, OS-4, OS-7..OS-9: outreach actions via shared dispatcher; every handler re-checks the tenant allowlist.
import {
  activateOutreachCampaignCommandSchema, Conflict, connectOutreachMailboxCommandSchema, contactEmailInputSchema,
  createOutreachCampaignCommandSchema, disconnectOutreachMailboxCommandSchema, importOutreachProspectsCommandSchema,
  OUTREACH_CAMPAIGN_ACTIVATE_ACTION, OUTREACH_CAMPAIGN_CREATE_ACTION, OUTREACH_CAMPAIGN_PAUSE_ACTION,
  OUTREACH_CAMPAIGN_TARGET, OUTREACH_DEFAULT_DAILY_CAP, OUTREACH_MAILBOX_CONNECT_ACTION,
  OUTREACH_MAILBOX_DISCONNECT_ACTION, OUTREACH_MAILBOX_TARGET, OUTREACH_MAX_PROSPECTS_PER_CAMPAIGN,
  OUTREACH_PROSPECT_STOP_ACTION, OUTREACH_PROSPECT_TARGET, OUTREACH_PROSPECTS_IMPORT_ACTION,
  pauseOutreachCampaignCommandSchema, stopOutreachProspectCommandSchema, TenantDenied, ValidationFailed,
  type ActionCommand, type OutreachRowReason, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { z } from "zod";
import type { ActionHandler } from "../actions/dispatch.js";
import { clockInstant, parseOrFail, pgCode, pgConstraint, tenantVisible } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { outreachAllowed, type OutreachAccessInput } from "./config.js";
import { hardSuppressionHit } from "./hard-suppression.js";
import {
  campaignMailboxIds, campaignRecord, loadCampaign, loadCampaignSteps, loadOutreachProfile, loadProspect,
  pauseCampaign, profileAddrProblem, prospectRecord, q1, qRows, stopProspect, type CampaignRow,
} from "./records.js";
import { clockMinutes, localMoment } from "./schedule.js";
import {
  contentDigest, missingVariables, prospectsDigest, renderTooLong, templateProblem, unknownVariableProblem,
} from "./templates.js";

const idInUse = () => new Conflict("The ID is already in use", { reason: "id_in_use" });
const refuse = (reason: string) => new Conflict(`Outreach refused: ${reason}`, { reason });
const ROLE_PARTS = new Set(["postmaster", "abuse", "mailer-daemon", "noreply", "no-reply"]);
const openerOf = (row: { readonly opener?: string | undefined }) => row.opener?.trim() || null;

const resolveExisting = (type: string, table: string) => async (tx: Transaction, t: Target): Promise<Target | null> => {
  if (t.type !== type) throw new ValidationFailed(`This action requires an ${type} target`);
  return (await q1(tx, `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2`, [t.tenantId, t.id]))
    ? { tenantId: t.tenantId, type, id: t.id } : null;
};
const resolveCampaign = resolveExisting(OUTREACH_CAMPAIGN_TARGET, "outreach_campaigns");
const resolveProspect = resolveExisting(OUTREACH_PROSPECT_TARGET, "outreach_prospects");
const resolveMailbox = resolveExisting(OUTREACH_MAILBOX_TARGET, "outreach_mailboxes");
const campaignOut = async (tx: Transaction, tid: string, cid: string, row?: CampaignRow) =>
  ({ ...campaignRecord(row ?? (await loadCampaign(tx, tid, cid))!, await campaignMailboxIds(tx, tid, cid)) });
const mbOut = (row: { id: string; email: string; status: string }, type: string) =>
  ({ result: { id: row.id, email: row.email, status: row.status }, event: { type, payload: { mailboxId: row.id } } });

const outreachAction = <S extends z.ZodType<{ payload: Record<string, unknown> }>>(
  resolveTarget: ActionHandler["resolveTarget"], schema: S,
  fn: (a: { tx: Transaction; tid: string; actorId: string; p: z.infer<S>["payload"];
    command: ActionCommand; now: Date; at: string }) => ReturnType<ActionHandler["handle"]>,
  mapError?: ActionHandler["mapError"],
): ActionHandler => ({
  resolveTarget, ...(mapError ? { mapError } : {}),
  handle({ tx, command, binding, now, config }) {
    const { payload: p } = parseOrFail(schema, command);
    const access = typeof config === "object" && config !== null
      ? (config as { outreach?: OutreachAccessInput }).outreach : undefined;
    if (!outreachAllowed(access, binding.tenantId)) throw new TenantDenied();
    return fn({ tx, tid: binding.tenantId, actorId: binding.actorId, p, command, now, at: clockInstant(now) });
  },
});

export const createCampaignHandler = outreachAction(
  async (tx, t) => {
    if (t.type !== OUTREACH_CAMPAIGN_TARGET) throw new ValidationFailed("Campaigns need an outreach_campaign target");
    if (!(await tenantVisible(tx, t.tenantId))) return null;
    if (await loadCampaign(tx, t.tenantId, t.id)) throw idInUse();
    return { tenantId: t.tenantId, type: OUTREACH_CAMPAIGN_TARGET, id: t.id };
  },
  createOutreachCampaignCommandSchema,
  async ({ tx, tid, actorId, p, at }) => {
    if (unknownVariableProblem(p.steps)) throw new ValidationFailed("unknown_variable");
    const mbIds = [...new Set(p.mailboxIds.map((id) => id.toLowerCase()))];
    const found = await qRows(tx, "SELECT id FROM outreach_mailboxes WHERE tenant_id=$1 AND id = ANY($2::uuid[])", [tid, mbIds]);
    if (found.length !== mbIds.length) throw new ValidationFailed("Unknown mailbox");
    const cap = p.dailyCapPerMailbox ?? OUTREACH_DEFAULT_DAILY_CAP;
    const digest = contentDigest({ steps: p.steps, window: p.window, dailyCapPerMailbox: cap, mailboxIds: mbIds });
    await tx.query(
      `INSERT INTO outreach_campaigns (tenant_id,id,name,window_start_min,window_end_min,daily_cap_per_mailbox,
         content_digest,created_by,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
      [tid, p.campaignId, p.name, clockMinutes(p.window.start), clockMinutes(p.window.end), cap, digest, actorId, at]);
    await tx.query(
      `INSERT INTO outreach_campaign_steps (tenant_id,campaign_id,step_number,delay_business_days,subject,body)
       SELECT $1, $2, s.n, s.d, s.subj, s.body FROM unnest($3::int[],$4::int[],$5::text[],$6::text[]) AS s(n,d,subj,body)`,
      [tid, p.campaignId, p.steps.map((_, i) => i + 1), p.steps.map((s) => s.delayBusinessDays),
        p.steps.map((s) => s.subject ?? null), p.steps.map((s) => s.body)]);
    await tx.query(
      "INSERT INTO outreach_campaign_mailboxes (tenant_id,campaign_id,mailbox_id) SELECT $1,$2,m FROM unnest($3::uuid[]) AS m",
      [tid, p.campaignId, mbIds]);
    return {
      result: await campaignOut(tx, tid, p.campaignId),
      event: { type: "outreach.campaign.created",
        payload: { campaignId: p.campaignId, steps: p.steps.length, mailboxes: mbIds.length } },
    };
  },
  (e) => (pgCode(e) === "23505" && pgConstraint(e) === "outreach_campaigns_pkey" ? idInUse() : undefined),
);

export const importProspectsHandler = outreachAction(
  resolveCampaign, importOutreachProspectsCommandSchema,
  async ({ tx, tid, p, at }) => {
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [`outreach-import:${tid}`]);
    const camp = (await loadCampaign(tx, tid, p.campaignId, true))!;
    if (camp.status === "active") throw refuse("campaign_active");
    if (camp.status !== "draft" && camp.status !== "paused") throw refuse("campaign_not_activatable");
    const [steps, mbIds] = [await loadCampaignSteps(tx, tid, camp.id), await campaignMailboxIds(tx, tid, camp.id)];
    const held = (await q1<{ n: number }>(tx,
      "SELECT count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2", [tid, camp.id]))!.n;
    const emails = p.prospects.map((r) => { const o = contactEmailInputSchema.safeParse(r.email); return o.success ? o.data : null; });
    const asked = [...new Set(emails.filter((e): e is string => e !== null))];
    const colSet = async (sql: string) => new Set((await qRows<{ e: string }>(tx, sql, [tid, asked])).map((r) => r.e));
    // Sequential queries: pg forbids concurrent queries on one PoolClient.
    const taken = await colSet("SELECT email AS e FROM outreach_prospects WHERE tenant_id=$1 AND email = ANY($2::text[])");
    const suppressed = await colSet(
      "SELECT address AS e FROM suppressions WHERE tenant_id=$1 AND channel='email' AND address = ANY($2::text[])");
    const denied = await colSet(`SELECT c.normalized_email AS e FROM crm_contacts c
      JOIN crm_contact_consent k ON k.tenant_id=c.tenant_id AND k.contact_id=c.id
      WHERE c.tenant_id=$1 AND k.channel='email' AND k.status='denied' AND c.normalized_email = ANY($2::text[])`);
    const load = new Map<string, number>(mbIds.map((id) => [id, 0]));
    for (const r of await qRows<{ mailbox_id: string; n: number }>(tx,
      "SELECT mailbox_id, count(*)::int AS n FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 GROUP BY mailbox_id",
      [tid, camp.id])) load.set(r.mailbox_id, r.n);
    const least = () => [...load.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
    const rejected: Array<{ index: number; reason: OutreachRowReason }> = [];
    const kept = new Set<string>();
    const rows: Array<readonly string[] | readonly (string | null)[]> = [];
    let imported = 0;
    const reasonOf = (row: (typeof p.prospects)[number], email: string | null): OutreachRowReason | null => {
      if (!email) return "invalid_email";
      const dup = taken.has(email) || kept.has(email);
      if (row.excluded) return dup ? "duplicate" : null;
      const vals = { firstName: row.firstName.trim(), company: row.company.trim(),
        industry: row.industry?.trim() ?? null, opener: openerOf(row) };
      if (ROLE_PARTS.has(email.slice(0, email.lastIndexOf("@")))) return "role_address";
      if (missingVariables(steps, vals).length > 0) return "missing_field";
      if (renderTooLong(steps, vals)) return "render_too_long";
      const name = [vals.firstName, row.lastName ?? ""].join(" ").trim();
      if (hardSuppressionHit({ email, website: row.website ?? null, company: vals.company, name })) return "hard_suppressed";
      if (suppressed.has(email)) return "suppressed";
      if (denied.has(email)) return "consent_denied";
      if (dup) return "duplicate";
      return row.mailboxId !== undefined && !load.has(row.mailboxId.toLowerCase()) ? "mailbox_not_in_campaign" : null;
    };
    for (const [index, row] of p.prospects.entries()) {
      const email = emails[index]!;
      const reason = reasonOf(row, email);
      if (reason) { rejected.push({ index, reason }); continue; }
      const named = row.mailboxId?.toLowerCase();
      const mb = named !== undefined && load.has(named) ? named : least();
      load.set(mb, load.get(mb)! + 1);
      kept.add(email);
      const status = row.excluded ? "excluded" : "pending";
      if (status === "pending") imported += 1;
      rows.push([derivedId(tid, "outreach-prospect", email), mb, email, row.firstName.trim(), row.lastName ?? null,
        row.company.trim(), row.industry?.trim() || null, status === "pending" ? openerOf(row) : null, row.website ?? null, status]);
    }
    if (held + rows.length > OUTREACH_MAX_PROSPECTS_PER_CAMPAIGN)
      throw new ValidationFailed("A campaign holds at most 5,000 prospects");
    if (rows.length > 0) await tx.query(
      `INSERT INTO outreach_prospects (tenant_id,id,campaign_id,mailbox_id,email,first_name,last_name,company,
         industry,opener,website,status,created_at,updated_at)
       SELECT $1, t.id, $2, t.mb, t.em, t.fn, t.ln, t.co, t.ind, t.op, t.web, t.st, $3, $3
         FROM unnest($4::uuid[],$5::uuid[],$6::text[],$7::text[],$8::text[],$9::text[],$10::text[],
           $11::text[],$12::text[],$13::text[]) AS t(id,mb,em,fn,ln,co,ind,op,web,st)`,
      [tid, camp.id, at, ...Array.from({ length: 10 }, (_, col) => rows.map((r) => r[col]))]);
    const excluded = rows.length - imported;
    return {
      result: { imported, excluded, rejected },
      event: { type: "outreach.prospects.imported", payload: { campaignId: camp.id, imported, excluded, rejected: rejected.length } },
    };
  },
);

export const activateCampaignHandler = outreachAction(
  resolveCampaign, activateOutreachCampaignCommandSchema,
  async ({ tx, tid, p, command, now, at }) => {
    const camp = (await loadCampaign(tx, tid, p.campaignId, true))!;
    if (camp.status !== "draft" && camp.status !== "paused") throw refuse("campaign_not_activatable");
    const open = await qRows<{ id: string; status: string }>(tx,
      "SELECT id, status FROM outreach_prospects WHERE tenant_id=$1 AND campaign_id=$2 AND status IN ('pending','active') ORDER BY id",
      [tid, camp.id]);
    if (camp.content_digest !== p.contentDigest || prospectsDigest(open) !== p.prospectsDigest || open.length !== p.prospectCount)
      throw refuse("campaign_changed");
    if (open.length === 0) throw refuse("no_prospects");
    if (await q1(tx, `SELECT 1 FROM outreach_campaign_mailboxes cm
      LEFT JOIN outreach_mailboxes m ON m.tenant_id=cm.tenant_id AND m.id=cm.mailbox_id
      WHERE cm.tenant_id=$1 AND cm.campaign_id=$2 AND m.status IS DISTINCT FROM 'active'`, [tid, camp.id]))
      throw refuse("mailbox_unavailable");
    const profile = await loadOutreachProfile(tx, tid);
    if (!profile?.time_zone) throw refuse("time_zone_missing");
    const addrErr = profileAddrProblem(profile);
    if (addrErr) throw refuse(addrErr);
    const tplErr = templateProblem(await loadCampaignSteps(tx, tid, camp.id));
    if (tplErr) throw refuse(tplErr);
    await tx.query(
      `UPDATE outreach_campaigns SET status='active', paused_reason=NULL, activation_approval_id=$3, activated_at=$4, updated_at=$4
        WHERE tenant_id=$1 AND id=$2`, [tid, camp.id, command.approvalReference.id, at]);
    await tx.query(
      `UPDATE outreach_prospects SET status='active', next_step=1, next_due_on=$3::date, updated_at=$4
        WHERE tenant_id=$1 AND campaign_id=$2 AND status='pending'`,
      [tid, camp.id, localMoment(profile.time_zone, now.getTime()).date, at]);
    return {
      result: await campaignOut(tx, tid, camp.id),
      event: { type: "outreach.campaign.activated",
        payload: { campaignId: camp.id, prospects: open.length, approvalId: command.approvalReference.id } },
    };
  },
);

export const pauseCampaignHandler = outreachAction(
  resolveCampaign, pauseOutreachCampaignCommandSchema,
  async ({ tx, tid, p, at }) => {
    const cur = (await loadCampaign(tx, tid, p.campaignId, true))!;
    const changed = await pauseCampaign(tx, tid, cur.id, "owner", at);
    return {
      result: await campaignOut(tx, tid, cur.id, changed ? undefined : cur),
      event: { type: "outreach.campaign.paused", payload: { campaignId: cur.id, changed } },
    };
  },
);

export const stopProspectHandler = outreachAction(
  resolveProspect, stopOutreachProspectCommandSchema,
  async ({ tx, tid, p, at }) => {
    const changed = await stopProspect(tx, tid, p.prospectId, "stopped", at);
    const row = (await loadProspect(tx, tid, p.prospectId))!;
    return {
      result: { ...prospectRecord(row) },
      event: { type: "outreach.prospect.stopped", payload: { prospectId: row.id, campaignId: row.campaign_id, changed } },
    };
  },
);

export const connectMailboxHandler = outreachAction(
  async (tx, t) => {
    if (t.type !== OUTREACH_MAILBOX_TARGET) throw new ValidationFailed("Mailboxes need an outreach_mailbox target");
    return (await tenantVisible(tx, t.tenantId)) ? { tenantId: t.tenantId, type: OUTREACH_MAILBOX_TARGET, id: t.id } : null;
  },
  connectOutreachMailboxCommandSchema,
  async ({ tx, tid, actorId, p, at }) => {
    // Explicit params avoid EXCLUDED.sealed_refresh_token (runtime role lacks SELECT on it); id=$2 keeps seal binding.
    const row = await q1<{ id: string; email: string; status: string }>(tx,
      `INSERT INTO outreach_mailboxes (tenant_id,id,email,display_name,status,sealed_refresh_token,granted_scopes,
         daily_limit,connected_by,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,$9)
       ON CONFLICT (tenant_id, email) DO UPDATE SET status='active', sealed_refresh_token=$5, display_name=$4,
         daily_limit=$7, paused_until=NULL, pause_reason=NULL, updated_at=$9 WHERE outreach_mailboxes.id = $2
       RETURNING id, email, status`,
      [tid, p.mailboxId, p.email, p.displayName, p.sealedRefreshToken, p.grantedScopes, p.dailyLimit, actorId, at]);
    if (!row) throw refuse("mailbox_id_mismatch");
    return mbOut(row, "outreach.mailbox.connected");
  },
);

export const disconnectMailboxHandler = outreachAction(
  resolveMailbox, disconnectOutreachMailboxCommandSchema,
  async ({ tx, tid, p, at }) => mbOut((await q1<{ id: string; email: string; status: string }>(tx,
    `UPDATE outreach_mailboxes SET status='disconnected', sealed_refresh_token=NULL, updated_at=$3
      WHERE tenant_id=$1 AND id=$2 RETURNING id, email, status`, [tid, p.mailboxId, at]))!, "outreach.mailbox.disconnected"),
);

export const outreachHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [OUTREACH_CAMPAIGN_CREATE_ACTION]: createCampaignHandler,
  [OUTREACH_PROSPECTS_IMPORT_ACTION]: importProspectsHandler,
  [OUTREACH_CAMPAIGN_ACTIVATE_ACTION]: activateCampaignHandler,
  [OUTREACH_CAMPAIGN_PAUSE_ACTION]: pauseCampaignHandler,
  [OUTREACH_PROSPECT_STOP_ACTION]: stopProspectHandler,
  [OUTREACH_MAILBOX_CONNECT_ACTION]: connectMailboxHandler,
  [OUTREACH_MAILBOX_DISCONNECT_ACTION]: disconnectMailboxHandler,
});
