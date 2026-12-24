// M6 agent controls & candidates (agents.md G-2..G-9, G-14, G-15, G-22).
import {
  DEFAULT_FOLLOW_UP_SETTINGS, DEFAULT_MAX_COST_MICROS_PER_DAY, ValidationFailed, agentKindConfigSchemas,
  isTemplatedKind,
  type AgentKind, type AgentKindSettings, type AgentKindStatus, type CompanyBudget, type FollowUpSettings,
  type FollowUpSkipReason, type FollowUpStatus, type FollowUpStopReason, type FollowUpSwitchReason,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { advisoryLock } from "../automation/worker-loop.js";
import { offsetAt } from "../booking/time-zone.js";
import { consentBlock, usableEmail } from "../delivery/policy.js";
import { atWarningLine, companyFigures, costSpent, effectiveCostCap } from "./cost.js";
import { DAY_MS, HOUR_MS, countSince, iso, qOne, qRows } from "./shared.js";
import { readTenantStopped } from "./stop.js";
export { buildPrompt } from "./candidates.js";
export { agentActorId } from "./principals.js";

export interface SettingsRow {
  agent_kind: AgentKind; config: AgentKindSettings["config"]; max_cost_micros_per_day: number; enabled: boolean;
  max_drafts_per_day: number; max_drafts_per_contact: number; contact_window_hours: number; wait_hours: number;
  lookback_days: number; quiet_start_minute: number; quiet_end_minute: number; time_zone: string;
  killed_at: Date | null; killed_by: string | null; kill_note: string | null; revision: number; updated_at: Date;
}
export interface AgentControls {
  readonly settings: FollowUpSettings; readonly revision: number; readonly updatedAt: Date | null;
  readonly killed: { readonly at: Date; readonly by: string; readonly note: string | null } | null;
  readonly config: AgentKindSettings["config"]; readonly maxCostMicrosPerDay: number;
  /** G-28: the whole tenant is stopped, whatever this kind's own switch says. */
  readonly stopped?: boolean;
}
export const SETTINGS_COLUMNS = `agent_kind, config, max_cost_micros_per_day, enabled, max_drafts_per_day,
  max_drafts_per_contact, contact_window_hours, wait_hours, lookback_days, quiet_start_minute, quiet_end_minute,
  time_zone, killed_at, killed_by, kill_note, revision, updated_at`;
export const controlsFromRow = (r: SettingsRow | undefined, kind: AgentKind = "inquiry_followup"): AgentControls =>
  !r ? { settings: DEFAULT_FOLLOW_UP_SETTINGS, revision: 0, updatedAt: null, killed: null,
    config: agentKindConfigSchemas[kind].parse({}) as AgentKindSettings["config"],
    maxCostMicrosPerDay: DEFAULT_MAX_COST_MICROS_PER_DAY } : {
    settings: { enabled: r.enabled, maxDraftsPerDay: r.max_drafts_per_day, maxDraftsPerContact: r.max_drafts_per_contact,
      contactWindowHours: r.contact_window_hours, waitHours: r.wait_hours, lookbackDays: r.lookback_days,
      quietStartMinute: r.quiet_start_minute, quietEndMinute: r.quiet_end_minute, timeZone: r.time_zone },
    revision: r.revision, updatedAt: r.updated_at, config: r.config, maxCostMicrosPerDay: r.max_cost_micros_per_day,
    killed: r.killed_at && r.killed_by ? { at: r.killed_at, by: r.killed_by, note: r.kill_note } : null,
  };
/** Lock order: global switch -> tenant stop (shared) -> settings row. */
export const loadControls = async (
  tx: Transaction, tid: string, lock: boolean, kind: AgentKind = "inquiry_followup",
): Promise<AgentControls> => {
  const stopped = await readTenantStopped(tx, tid, lock);
  return { ...controlsFromRow(await qOne<SettingsRow>(tx,
    `SELECT ${SETTINGS_COLUMNS} FROM agent_settings WHERE tenant_id=$1 AND agent_kind=$2${lock ? " FOR UPDATE" : ""}`,
    [tid, kind]), kind), stopped };
};
// G-3: shared lock on drafts, exclusive on flip; missing row fails closed as killed.
const GLOBAL_LOCK = "agent-global-switch";
export const readGlobalKilled = async (tx: Transaction, lock: boolean) => {
  if (lock) await advisoryLock(tx, GLOBAL_LOCK, true);
  return (await qOne<{ killed: boolean }>(tx, "SELECT killed FROM agent_global_switch WHERE id"))?.killed ?? true;
};
export async function setGlobalAgentSwitch(
  tx: Transaction, i: { readonly killed: boolean; readonly note?: string | null; readonly now: Date },
) {
  if (!Number.isFinite(i.now.getTime())) throw new ValidationFailed("Invalid time");
  await advisoryLock(tx, GLOBAL_LOCK);
  await tx.query("UPDATE agent_global_switch SET killed=$1, note=$2, updated_at=$3 WHERE id", [i.killed, i.note ?? null, i.now]);
}
export function inQuietHours(s: FollowUpSettings, now: Date): boolean {
  if (s.quietStartMinute === s.quietEndMinute) return false;
  const min = Math.floor((((now.getTime() + offsetAt(s.timeZone, now.getTime())) % DAY_MS) + DAY_MS) % DAY_MS / 60_000);
  return s.quietStartMinute < s.quietEndMinute
    ? min >= s.quietStartMinute && min < s.quietEndMinute : min >= s.quietStartMinute || min < s.quietEndMinute;
}
export const gate = (c: AgentControls, g: boolean, now: Date): FollowUpSwitchReason | null =>
  g ? "global_killed" : !c.settings.enabled ? "disabled" : c.killed || c.stopped ? "tenant_killed" : inQuietHours(c.settings, now) ? "quiet_hours" : null;
export const draftsToday = (tx: Transaction, tid: string, now: Date) =>
  countSince(tx, "SELECT count(*)::text AS n FROM agent_followups WHERE tenant_id=$1 AND outcome='drafted' AND created_at > $2",
    [tid, new Date(now.getTime() - DAY_MS)]);
export const contactDrafts = (tx: Transaction, tid: string, cid: string, s: FollowUpSettings, now: Date) =>
  countSince(tx, "SELECT count(*)::text AS n FROM agent_followups WHERE tenant_id=$1 AND contact_id=$2 AND outcome='drafted'" +
    " AND created_at > $3", [tid, cid, new Date(now.getTime() - s.contactWindowHours * HOUR_MS)]);

type HasBudget = { readonly companyBudget: CompanyBudget };
const readStatus = async (tx: Transaction, tid: string, kind: AgentKind, now: Date) => {
  const controls = await loadControls(tx, tid, false, kind), globalKilled = await readGlobalKilled(tx, false);
  const spent = await costSpent(tx, tid, kind, now);
  const cap = await effectiveCostCap(tx, tid, kind, controls.maxCostMicrosPerDay, now);
  const companyBudget = await companyFigures(tx, tid, now);
  const noBudget: FollowUpStopReason | null = spent >= cap ? "cost_cap"
    : companyBudget.spentMicros >= companyBudget.capMicros ? "company_budget" : null;
  return { controls, blockedBy: gate(controls, globalKilled, now) as FollowUpStopReason | null, noBudget, base: {
    revision: controls.revision, updatedAt: iso(controls.updatedAt), globalKilled,
    killed: controls.killed ? { at: controls.killed.at.toISOString(), by: controls.killed.by, note: controls.killed.note } : null,
    costSpentMicros: spent, costCapMicros: cap, costWarning: atWarningLine(spent, cap), companyBudget,
  } };
};
export async function followUpStatus(tx: Transaction, tid: string, now: Date): Promise<FollowUpStatus & HasBudget> {
  const s = await readStatus(tx, tid, "inquiry_followup", now);
  const blockedBy = s.blockedBy
    ?? ((await draftsToday(tx, tid, now)) >= s.controls.settings.maxDraftsPerDay ? "daily_cap" : s.noBudget);
  return { settings: { ...s.controls.settings }, canDraft: blockedBy === null, blockedBy, ...s.base };
}
export async function agentKindStatus(tx: Transaction, tid: string, kind: AgentKind, now: Date): Promise<AgentKindStatus & HasBudget> {
  const s = await readStatus(tx, tid, kind, now);
  const blockedBy = s.blockedBy ?? (isTemplatedKind(kind) ? null : s.noBudget);
  const { enabled, quietStartMinute, quietEndMinute, timeZone } = s.controls.settings;
  return { agentKind: kind, canRun: blockedBy === null, blockedBy, ...s.base, settings: {
    enabled, quietStartMinute, quietEndMinute, timeZone, maxCostMicrosPerDay: s.controls.maxCostMicrosPerDay, config: s.controls.config,
  } };
}

export interface Candidate { readonly intakeItemId: string; readonly contactId: string; readonly createdAt: Date }
export async function findCandidates(
  tx: Transaction, tid: string, s: FollowUpSettings, now: Date, limit: number, runId: string,
): Promise<Candidate[]> {
  if (limit < 1) return [];
  return (await qRows<{ id: string; contact_id: string; created_at: Date }>(tx,
    `SELECT i.id, i.contact_id, i.created_at FROM intake_items i
      WHERE i.tenant_id=$1 AND i.contact_id IS NOT NULL AND i.status IN ('new_contact','linked')
        AND i.created_at <= $2 AND i.created_at > $3
        AND NOT EXISTS (SELECT 1 FROM intake_items l WHERE l.tenant_id=i.tenant_id AND l.contact_id=i.contact_id
          AND (l.created_at, l.id) > (i.created_at, i.id))
        AND NOT EXISTS (SELECT 1 FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id
          AND (f.outcome='drafted' OR f.run_id=$5))
        AND NOT EXISTS (SELECT 1 FROM inbox_replies r WHERE r.tenant_id=i.tenant_id AND r.contact_id=i.contact_id
          AND r.status<>'discarded' AND r.created_at >= i.created_at)
      ORDER BY (SELECT max(f.created_at) FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id)
        ASC NULLS FIRST, i.created_at, i.id LIMIT $4`,
    [tid, new Date(now.getTime() - s.waitHours * HOUR_MS), new Date(now.getTime() - s.lookbackDays * DAY_MS), limit, runId],
  )).map((r) => ({ intakeItemId: r.id, contactId: r.contact_id, createdAt: r.created_at }));
}
export const loadInquiry = async (tx: Transaction, tid: string, id: string, cid: string): Promise<Candidate | null> => {
  const r = await qOne<{ created_at: Date }>(tx,
    "SELECT created_at FROM intake_items WHERE tenant_id=$1 AND id=$2 AND contact_id=$3 AND status IN ('new_contact','linked')",
    [tid, id, cid]);
  return r ? { intakeItemId: id, contactId: cid, createdAt: r.created_at } : null;
};
export const contactConsentSql = (ch: "email" | "sms") => {
  const addr = ch === "email" ? "normalized_email" : "e164_phone";
  return `EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.channel='${ch}' AND s.address=c.${addr})`
    + ` AS suppressed_${ch}, (SELECT k.status::text FROM crm_contact_consent k WHERE k.tenant_id=c.tenant_id`
    + ` AND k.contact_id=c.id AND k.channel='${ch}') AS consent_${ch}`;
};
export async function checkCandidate(
  tx: Transaction, tid: string, c: Candidate, s: FollowUpSettings, now: Date,
): Promise<FollowUpSkipReason | null> {
  if (await qOne(tx, "SELECT 1 FROM intake_items WHERE tenant_id=$1 AND contact_id=$2 AND (created_at, id) > ($3, $4) LIMIT 1",
    [tid, c.contactId, c.createdAt, c.intakeItemId])) return "superseded";
  const ct = await qOne<{ email: string | null; suppressed_email: boolean; consent_email: "granted" | "denied" | null }>(tx,
    `SELECT c.normalized_email AS email, ${contactConsentSql("email")} FROM crm_contacts c WHERE c.tenant_id=$1 AND c.id=$2`,
    [tid, c.contactId]);
  if (!ct || usableEmail(ct.email) === null) return "no_email";
  const b = consentBlock({ channel: "email", purpose: "transactional", consent: ct.consent_email, suppressed: ct.suppressed_email });
  if (b === "suppressed" || b === "consent_denied") return b;
  if (await qOne(tx,
    "SELECT 1 FROM inbox_replies WHERE tenant_id=$1 AND contact_id=$2 AND status<>'discarded' AND created_at >= $3 LIMIT 1",
    [tid, c.contactId, c.createdAt])) return "answered";
  return (await contactDrafts(tx, tid, c.contactId, s, now)) >= s.maxDraftsPerContact ? "contact_cap" : null;
}
