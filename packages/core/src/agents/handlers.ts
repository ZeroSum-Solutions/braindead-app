// M6 agent actions (agents.md G-2, G-3, G-6, G-14..G-16). Settings as member; runs/decisions as agent principal.
import {
  APPROVAL_DEFAULT_MINUTES, Conflict, DEFAULT_MAX_COST_MICROS_PER_DAY, KIND_RUN_FINISH_ACTION,
  KIND_RUN_START_ACTION, KIND_SKIP_ACTION, REMINDER_QUEUE_ACTION, REVIEW_QUEUE_ACTION,
  TEMPLATE_REVISION_CREATE_ACTION, TEMPLATE_STANDING_GRANT_ACTION, TenantDenied, ValidationFailed,
  agentKindConfigSchemas, costWarnCommandSchema, draftFollowUpCommandSchema, finishFollowUpRunCommandSchema,
  killAgentKindCommandSchema, killFollowUpCommandSchema, parseAgentKindConfig, resumeAgentKindCommandSchema,
  resumeFollowUpCommandSchema, skipFollowUpCommandSchema, stallRunCommandSchema, startFollowUpRunCommandSchema,
  updateAgentKindSettingsCommandSchema, updateFollowUpSettingsCommandSchema,
  type AgentKind, type FollowUpSkipReason, type FollowUpStopReason, type Permission, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { idInUse, parseOrFail } from "../crm/rows.js";
import { replySendPayload, SEND_REPLY_ACTION } from "../inbox/replies.js";
import { requireMember } from "../members/access.js";
import { checkCandidate, loadInquiry } from "./candidates.js";
import { agentKindStatus, draftsToday, followUpStatus, gate, loadControls, readGlobalKilled } from "./controls.js";
import { costSpent, effectiveCostCap } from "./cost.js";
import { loadDecision, loadRun } from "./records.js";
import { qOne, recordSkip, requireOpenRun, resolveNewDecision, resolveRun, resolveSettings, staleRevision } from "./shared.js";

const UPDATE_SETTINGS = "agent.settings.update";
const KILL = "agent.kill";
const RESUME = "agent.resume";
const UPDATE_KIND_SETTINGS = "agent.kind.settings.update";
const KILL_KIND = "agent.kind.kill";
const RESUME_KIND = "agent.kind.resume";
export const START_RUN_ACTION = "agent.run.start";
export const FINISH_RUN_ACTION = "agent.run.finish";
export const SKIP_ACTION = "agent.followup.skip";
export const DRAFT_ACTION = "agent.followup.draft";
export const STALL_RUN_ACTION = "agent.run.stall";
export const COST_WARN_ACTION = "agent.cost.warn";

export const AGENT_COMMON_ACTIONS: readonly string[] = Object.freeze([STALL_RUN_ACTION, COST_WARN_ACTION]);
export const AGENT_KIND_ACTIONS: Readonly<Record<AgentKind, readonly string[]>> = Object.freeze({
  inquiry_followup: Object.freeze([START_RUN_ACTION, FINISH_RUN_ACTION, SKIP_ACTION, DRAFT_ACTION]),
  appointment_reminder: Object.freeze([REMINDER_QUEUE_ACTION, KIND_RUN_START_ACTION, KIND_RUN_FINISH_ACTION, KIND_SKIP_ACTION]),
  review_request: Object.freeze([REVIEW_QUEUE_ACTION, KIND_RUN_START_ACTION, KIND_RUN_FINISH_ACTION, KIND_SKIP_ACTION]),
  document_intake: Object.freeze([]), voice_receptionist: Object.freeze([]),
});
export const AGENT_ACTIONS: readonly string[] = Object.freeze([
  ...new Set([...Object.values(AGENT_KIND_ACTIONS).flat(), ...AGENT_COMMON_ACTIONS]),
]);
export const AGENT_MEMBER_PERMISSIONS: Readonly<Record<string, Permission>> = Object.freeze({
  [UPDATE_SETTINGS]: "agents", [KILL]: "inbox.drafts", [RESUME]: "agents",
  [UPDATE_KIND_SETTINGS]: "agents", [KILL_KIND]: "inbox.drafts", [RESUME_KIND]: "agents",
  [TEMPLATE_REVISION_CREATE_ACTION]: "agents", [TEMPLATE_STANDING_GRANT_ACTION]: "agents",
});

const resolveAgentSettings = (tx: Transaction, t: Target) =>
  resolveSettings(tx, t, "agent_settings", "Agent settings actions require an agent_settings target");
const resolveExistingRun = (tx: Transaction, t: Target) => resolveRun(tx, t, loadRun);
const resolveNewFollowUp = (tx: Transaction, t: Target) => resolveNewDecision(tx, t, "agent_followup", loadDecision);
const statusFor = (tx: Transaction, tid: string, kind: AgentKind, now: Date) =>
  kind === "inquiry_followup" ? followUpStatus(tx, tid, now) : agentKindStatus(tx, tid, kind, now);
const requireOtherKind = (k: AgentKind) => {
  if (k === "inquiry_followup") throw new ValidationFailed("inquiry_followup settings use the follow-up routes");
};
const BASE_COLS = ["enabled", "quiet_start_minute", "quiet_end_minute", "time_zone", "updated_by", "updated_at"];
const FU_COLS = [...BASE_COLS, "max_drafts_per_day", "max_drafts_per_contact", "contact_window_hours", "wait_hours", "lookback_days"];

async function saveSettings(
  tx: Transaction, tid: string, kind: AgentKind, expRev: number, cols: string[], insVals: unknown[], updSets: string[], updVals: unknown[],
) {
  const cur = await loadControls(tx, tid, true, kind);
  if (cur.revision !== expRev) throw staleRevision(cur.revision);
  if (cur.revision === 0) {
    const ph = cols.map((_, i) => `$${i + 1}`).join(",");
    if ((await tx.query(`INSERT INTO agent_settings (${cols.join(",")}) VALUES (${ph}) ON CONFLICT (tenant_id, agent_kind) DO NOTHING`,
      insVals)).rowCount === 0) throw staleRevision((await loadControls(tx, tid, false, kind)).revision);
  } else await tx.query(`UPDATE agent_settings SET ${updSets.join(",")} WHERE tenant_id=$1 AND agent_kind=$2`, [tid, kind, ...updVals]);
}

const switchHandler = (
  kill: boolean, parse: (cmd: Parameters<ActionHandler["handle"]>[0]["command"]) => { kind: AgentKind; note: string | null },
): ActionHandler => ({
  resolveTarget: resolveAgentSettings,
  async handle({ tx, command, binding, now }) {
    const tid = binding.tenantId;
    await requireMember(tx, tid, binding.actorId, kill ? "inbox.drafts" : "agents");
    const { kind, note } = parse(command);
    if (kill) {
      await tx.query("INSERT INTO agent_settings (tenant_id, agent_kind, config, updated_at) VALUES ($1,$2,$3,$4)" +
        " ON CONFLICT (tenant_id, agent_kind) DO NOTHING", [tid, kind, JSON.stringify(agentKindConfigSchemas[kind].parse({})), now]);
      if (!(await loadControls(tx, tid, true, kind)).killed)
        await tx.query("UPDATE agent_settings SET killed_at=$3, killed_by=$4, kill_note=$5 WHERE tenant_id=$1 AND agent_kind=$2",
          [tid, kind, now, binding.actorId, note]);
    } else if ((await loadControls(tx, tid, true, kind)).killed) {
      await tx.query("UPDATE agent_settings SET killed_at=NULL, killed_by=NULL, kill_note=NULL WHERE tenant_id=$1 AND agent_kind=$2",
        [tid, kind]);
    }
    return { result: await statusFor(tx, tid, kind, now) };
  },
});

export async function insertAgentRun(
  tx: Transaction, tid: string, kind: AgentKind,
  input: { runId: string; requestedBy: string | null; maxDecisions: number }, stop: FollowUpStopReason | null, now: Date,
) {
  await tx.query(`INSERT INTO agent_runs (tenant_id, id, agent, requested_by, started_at, finished_at, status, stop_reason, max_decisions)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [tid, input.runId, kind, input.requestedBy, now, stop ? now : null, stop ? "stopped" : "running", stop, input.maxDecisions]);
  return { result: (await loadRun(tx, tid, input.runId))! };
}

export async function closeRun(
  tx: Transaction, tid: string, runId: string, kind: AgentKind, now: Date, stopReason: FollowUpStopReason | null,
): Promise<void> {
  const table = kind === "inquiry_followup" ? "agent_followups" : "agent_decisions";
  const cond = kind === "inquiry_followup" ? "outcome='drafted'" : "outcome<>'skipped'";
  await tx.query(
    `UPDATE agent_runs r SET finished_at=$3, status=$4, stop_reason=$5, considered=c.considered, drafted=c.drafted, skipped=c.skipped,
       model=u.model, input_tokens=u.input_tokens, output_tokens=u.output_tokens, cost_micros=u.cost_micros
       FROM (SELECT count(*)::int AS considered, (count(*) FILTER (WHERE ${cond}))::int AS drafted,
         (count(*) FILTER (WHERE outcome='skipped'))::int AS skipped FROM ${table} WHERE tenant_id=$1 AND run_id=$2) c,
         (SELECT min(model) AS model, coalesce(sum(input_tokens), 0)::int AS input_tokens,
           coalesce(sum(output_tokens), 0)::int AS output_tokens, coalesce(sum(cost_micros), 0)::bigint AS cost_micros
           FROM agent_model_calls WHERE tenant_id=$1 AND run_id=$2) u
      WHERE r.tenant_id=$1 AND r.id=$2`, [tid, runId, now, stopReason ? "stopped" : "completed", stopReason]);
}
export async function closeRunIfOpen(
  tx: Transaction, tid: string, runId: string, expectedKind: AgentKind, stopReason: FollowUpStopReason | null, now: Date,
) {
  const run = (await loadRun(tx, tid, runId, true))!;
  if (run.agent !== expectedKind) throw new TenantDenied();
  if (run.status === "running") await closeRun(tx, tid, runId, run.agent, now, stopReason);
  return { result: (await loadRun(tx, tid, runId))! };
}

async function requireOpenRunAndInquiry(tx: Transaction, tid: string, p: { runId: string; intakeItemId: string; contactId: string }) {
  const inquiry = await loadInquiry(tx, tid, p.intakeItemId, p.contactId);
  if (!inquiry) throw new TenantDenied();
  await requireOpenRun(tx, tid, p.runId, "inquiry_followup", "agent_followups");
  return inquiry;
}
const skipFollowUp = (
  tx: Transaction, tid: string, p: { followupId: string; runId: string; intakeItemId: string; contactId: string },
  reason: FollowUpSkipReason, now: Date,
) => recordSkip(tx,
  `INSERT INTO agent_followups (tenant_id, id, run_id, intake_item_id, contact_id, outcome, reason, created_at)
   VALUES ($1,$2,$3,$4,$5,'skipped',$6,$7)`, [tid, p.followupId, p.runId, p.intakeItemId, p.contactId, reason, now],
  (t) => loadDecision(t, tid, p.followupId), "agent.followup.skipped", { runId: p.runId, followupId: p.followupId, reason });

export const agentHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [UPDATE_SETTINGS]: {
    resolveTarget: resolveAgentSettings,
    async handle({ tx, command, binding, now }) {
      await requireMember(tx, binding.tenantId, binding.actorId, "agents");
      const { payload: p } = parseOrFail(updateFollowUpSettingsCommandSchema, command);
      const base = [p.enabled, p.quietStartMinute, p.quietEndMinute, p.timeZone, binding.actorId, now,
        p.maxDraftsPerDay, p.maxDraftsPerContact, p.contactWindowHours, p.waitHours, p.lookbackDays];
      const sets = [...FU_COLS.map((c, i) => `${c}=$${i + 3}`),
        `max_cost_micros_per_day=coalesce($${FU_COLS.length + 3}::integer, max_cost_micros_per_day)`, "revision=revision+1"];
      await saveSettings(tx, binding.tenantId, "inquiry_followup", p.expectedRevision,
        ["tenant_id", "agent_kind", ...FU_COLS, "max_cost_micros_per_day", "revision"],
        [binding.tenantId, "inquiry_followup", ...base, p.maxCostMicrosPerDay ?? DEFAULT_MAX_COST_MICROS_PER_DAY, 1],
        sets, [...base, p.maxCostMicrosPerDay ?? null]);
      return { result: await followUpStatus(tx, binding.tenantId, now) };
    },
  },
  [KILL]: switchHandler(true, (c) => ({ kind: "inquiry_followup", note: parseOrFail(killFollowUpCommandSchema, c).payload.note ?? null })),
  [RESUME]: switchHandler(false, (c) => { parseOrFail(resumeFollowUpCommandSchema, c); return { kind: "inquiry_followup", note: null }; }),
  [UPDATE_KIND_SETTINGS]: {
    resolveTarget: resolveAgentSettings,
    async handle({ tx, command, binding, now }) {
      await requireMember(tx, binding.tenantId, binding.actorId, "agents");
      const { payload: p } = parseOrFail(updateAgentKindSettingsCommandSchema, command);
      requireOtherKind(p.agentKind);
      const cfg = parseAgentKindConfig(p.agentKind, p.config);
      if (p.enabled && p.agentKind === "document_intake")
        throw new Conflict("This agent kind is not available yet", { reason: "kind_not_available" });
      if (p.enabled && p.agentKind === "review_request" && !(cfg as { reviewUrl?: string }).reviewUrl)
        throw new ValidationFailed("Review requests need a review link before they can be turned on");
      const updCols = [...BASE_COLS, "max_cost_micros_per_day", "config"];
      const base = [p.enabled, p.quietStartMinute, p.quietEndMinute, p.timeZone, binding.actorId, now,
        p.maxCostMicrosPerDay, JSON.stringify(cfg)];
      await saveSettings(tx, binding.tenantId, p.agentKind, p.expectedRevision,
        ["tenant_id", "agent_kind", ...updCols, "revision"], [binding.tenantId, p.agentKind, ...base, 1],
        [...updCols.map((c, i) => `${c}=$${i + 3}`), "revision=revision+1"], base);
      return { result: await agentKindStatus(tx, binding.tenantId, p.agentKind, now) };
    },
  },
  [KILL_KIND]: switchHandler(true, (c) => {
    const { payload: p } = parseOrFail(killAgentKindCommandSchema, c);
    requireOtherKind(p.agentKind);
    return { kind: p.agentKind, note: p.note ?? null };
  }),
  [RESUME_KIND]: switchHandler(false, (c) => {
    const { payload: p } = parseOrFail(resumeAgentKindCommandSchema, c);
    requireOtherKind(p.agentKind);
    return { kind: p.agentKind, note: null };
  }),
  [START_RUN_ACTION]: {
    resolveTarget: (tx, t) => resolveRun(tx, t, loadRun, "The run ID is already in use"),
    async handle({ tx, command, binding, now }) {
      const { payload: p } = parseOrFail(startFollowUpRunCommandSchema, command);
      const c = await loadControls(tx, binding.tenantId, false);
      let stop: FollowUpStopReason | null = gate(c, await readGlobalKilled(tx, false), now);
      if (!stop && (await draftsToday(tx, binding.tenantId, now)) >= c.settings.maxDraftsPerDay) stop = "daily_cap";
      if (!stop && (await costSpent(tx, binding.tenantId, "inquiry_followup", now)) >=
        await effectiveCostCap(tx, binding.tenantId, "inquiry_followup", c.maxCostMicrosPerDay, now)) stop = "cost_cap";
      return insertAgentRun(tx, binding.tenantId, "inquiry_followup", p, stop, now);
    },
  },
  [FINISH_RUN_ACTION]: {
    resolveTarget: resolveExistingRun,
    handle: ({ tx, command, binding, now }) => {
      const { payload: p } = parseOrFail(finishFollowUpRunCommandSchema, command);
      return closeRunIfOpen(tx, binding.tenantId, p.runId, "inquiry_followup", p.stopReason, now);
    },
  },
  [STALL_RUN_ACTION]: {
    resolveTarget: resolveExistingRun,
    handle: ({ tx, command, binding, now }) => {
      const { payload: p } = parseOrFail(stallRunCommandSchema, command);
      return closeRunIfOpen(tx, binding.tenantId, p.runId, p.agentKind, "stalled", now);
    },
  },
  [COST_WARN_ACTION]: {
    resolveTarget: resolveAgentSettings,
    async handle({ tx, command, binding, now }) {
      const { payload: p } = parseOrFail(costWarnCommandSchema, command);
      const c = await loadControls(tx, binding.tenantId, false, p.agentKind);
      const result = {
        agentKind: p.agentKind, localDate: p.localDate, spentMicros: await costSpent(tx, binding.tenantId, p.agentKind, now),
        capMicros: await effectiveCostCap(tx, binding.tenantId, p.agentKind, c.maxCostMicrosPerDay, now),
      };
      return { result, event: { type: "agent.cost_warning", payload: result } };
    },
  },
  [SKIP_ACTION]: {
    resolveTarget: resolveNewFollowUp,
    async handle({ tx, command, binding, now }) {
      const { payload: p } = parseOrFail(skipFollowUpCommandSchema, command);
      await requireOpenRunAndInquiry(tx, binding.tenantId, p);
      return skipFollowUp(tx, binding.tenantId, p, p.reason, now);
    },
  },
  // G-3..G-8, A-16: lock global -> settings -> run -> contact, read clock, re-check, write reply + approval + decision.
  [DRAFT_ACTION]: {
    resolveTarget: resolveNewFollowUp,
    async handle({ tx, command, binding, clock }) {
      const { payload: p } = parseOrFail(draftFollowUpCommandSchema, command);
      const tid = binding.tenantId;
      const globalKilled = await readGlobalKilled(tx, true);
      const controls = await loadControls(tx, tid, true);
      const inquiry = await requireOpenRunAndInquiry(tx, tid, p);
      await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [tid, p.contactId]);
      const now = clock();
      let reason: FollowUpSkipReason | null = gate(controls, globalKilled, now);
      if (!reason && (await draftsToday(tx, tid, now)) >= controls.settings.maxDraftsPerDay) reason = "daily_cap";
      reason ??= await checkCandidate(tx, tid, inquiry, controls.settings, now);
      if (reason) return skipFollowUp(tx, tid, p, reason, now);
      if (await qOne(tx, "SELECT 1 FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [tid, p.replyId])) throw idInUse("reply");
      await tx.query("INSERT INTO inbox_replies (tenant_id,id,contact_id,channel,subject,body,drafted_by,created_at)" +
        " VALUES ($1,$2,$3,'email',$4,$5,$6,$7)", [tid, p.replyId, p.contactId, p.subject, p.body, binding.actorId, now]);
      await tx.query(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)
        VALUES ($1,$2,$3,'inbox_reply',$4,$5,$6,$7,$8,$9)`,
      [tid, p.approvalId, SEND_REPLY_ACTION, p.replyId, JSON.stringify(await replySendPayload(tx, tid, p.replyId)),
        `Send the follow-up "${p.subject}"`.slice(0, 500), binding.actorId, now,
        new Date(now.getTime() + APPROVAL_DEFAULT_MINUTES * 60_000)]);
      await tx.query(`INSERT INTO agent_followups (tenant_id, id, run_id, intake_item_id, contact_id, outcome, reply_id, approval_id, created_at)
        VALUES ($1,$2,$3,$4,$5,'drafted',$6,$7,$8)`,
      [tid, p.followupId, p.runId, p.intakeItemId, p.contactId, p.replyId, p.approvalId, now]);
      return { result: (await loadDecision(tx, tid, p.followupId))!,
        event: { type: "agent.followup.drafted",
          payload: { runId: p.runId, followupId: p.followupId, replyId: p.replyId, approvalId: p.approvalId } } };
    },
  },
});
