// M6 agent controls (agents.md G-2..G-5, G-14, G-15): settings, kill switches, quiet hours, caps.
import {
  DEFAULT_FOLLOW_UP_SETTINGS, DEFAULT_MAX_COST_MICROS_PER_DAY, ValidationFailed, agentKindConfigSchemas, isTemplatedKind,
  type AgentKind, type AgentKindSettings, type AgentKindStatus, type FollowUpSettings, type FollowUpStatus,
  type FollowUpStopReason, type FollowUpSwitchReason,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { offsetAt } from "../booking/time-zone.js";
import { derivedId } from "../edge/ids.js";
import { atWarningLine, costSpent, effectiveCostCap } from "./cost.js";
import { DAY_MS, HOUR_MS, countSince, iso, qOne } from "./shared.js";

export const agentActorId = (tid: string, kind: AgentKind = "inquiry_followup") =>
  derivedId(tid, kind === "inquiry_followup" ? "followup-agent" : `${kind}-agent`, "actor");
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
export const loadControls = async (tx: Transaction, tid: string, lock: boolean, kind: AgentKind = "inquiry_followup") =>
  controlsFromRow(await qOne<SettingsRow>(tx,
    `SELECT ${SETTINGS_COLUMNS} FROM agent_settings WHERE tenant_id=$1 AND agent_kind=$2${lock ? " FOR UPDATE" : ""}`,
    [tid, kind]), kind);

// G-3: shared lock on drafts, exclusive on flip; missing row fails closed as killed.
const GLOBAL_LOCK = "agent-global-switch";
export const readGlobalKilled = async (tx: Transaction, lock: boolean) => {
  if (lock) await tx.query("SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))", [GLOBAL_LOCK]);
  return (await qOne<{ killed: boolean }>(tx, "SELECT killed FROM agent_global_switch WHERE id"))?.killed ?? true;
};
export async function setGlobalAgentSwitch(
  tx: Transaction, i: { readonly killed: boolean; readonly note?: string | null; readonly now: Date },
) {
  if (!Number.isFinite(i.now.getTime())) throw new ValidationFailed("Invalid time");
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [GLOBAL_LOCK]);
  await tx.query("UPDATE agent_global_switch SET killed=$1, note=$2, updated_at=$3 WHERE id", [i.killed, i.note ?? null, i.now]);
}
export function inQuietHours(s: FollowUpSettings, now: Date): boolean {
  if (s.quietStartMinute === s.quietEndMinute) return false;
  const min = Math.floor((((now.getTime() + offsetAt(s.timeZone, now.getTime())) % DAY_MS) + DAY_MS) % DAY_MS / 60_000);
  return s.quietStartMinute < s.quietEndMinute
    ? min >= s.quietStartMinute && min < s.quietEndMinute : min >= s.quietStartMinute || min < s.quietEndMinute;
}
export const gate = (c: AgentControls, g: boolean, now: Date): FollowUpSwitchReason | null =>
  g ? "global_killed" : !c.settings.enabled ? "disabled" : c.killed ? "tenant_killed" : inQuietHours(c.settings, now) ? "quiet_hours" : null;
export const draftsToday = (tx: Transaction, tid: string, now: Date) =>
  countSince(tx, "SELECT count(*)::text AS n FROM agent_followups WHERE tenant_id=$1 AND outcome='drafted' AND created_at > $2",
    [tid, new Date(now.getTime() - DAY_MS)]);
export const contactDrafts = (tx: Transaction, tid: string, cid: string, s: FollowUpSettings, now: Date) =>
  countSince(tx, "SELECT count(*)::text AS n FROM agent_followups WHERE tenant_id=$1 AND contact_id=$2 AND outcome='drafted'" +
    " AND created_at > $3", [tid, cid, new Date(now.getTime() - s.contactWindowHours * HOUR_MS)]);

const readStatus = async (tx: Transaction, tid: string, kind: AgentKind, now: Date) => {
  const controls = await loadControls(tx, tid, false, kind);
  const globalKilled = await readGlobalKilled(tx, false);
  const spent = await costSpent(tx, tid, kind, now);
  const cap = await effectiveCostCap(tx, tid, kind, controls.maxCostMicrosPerDay, now);
  const blockedBy: FollowUpStopReason | null = gate(controls, globalKilled, now);
  return { controls, blockedBy, spent, cap, base: {
    revision: controls.revision, updatedAt: iso(controls.updatedAt), globalKilled,
    killed: controls.killed ? { at: controls.killed.at.toISOString(), by: controls.killed.by, note: controls.killed.note } : null,
    costSpentMicros: spent, costCapMicros: cap, costWarning: atWarningLine(spent, cap),
  } };
};
export async function followUpStatus(tx: Transaction, tid: string, now: Date): Promise<FollowUpStatus> {
  const s = await readStatus(tx, tid, "inquiry_followup", now);
  let blockedBy: FollowUpStopReason | null = s.blockedBy;
  if (!blockedBy && (await draftsToday(tx, tid, now)) >= s.controls.settings.maxDraftsPerDay) blockedBy = "daily_cap";
  if (!blockedBy && s.spent >= s.cap) blockedBy = "cost_cap";
  return { settings: { ...s.controls.settings }, canDraft: blockedBy === null, blockedBy, ...s.base };
}
export async function agentKindStatus(tx: Transaction, tid: string, kind: AgentKind, now: Date): Promise<AgentKindStatus> {
  const s = await readStatus(tx, tid, kind, now);
  const blockedBy: FollowUpStopReason | null = !s.blockedBy && !isTemplatedKind(kind) && s.spent >= s.cap ? "cost_cap" : s.blockedBy;
  const { enabled, quietStartMinute, quietEndMinute, timeZone } = s.controls.settings;
  return { agentKind: kind, canRun: blockedBy === null, blockedBy, ...s.base,
    settings: { enabled, quietStartMinute, quietEndMinute, timeZone,
      maxCostMicrosPerDay: s.controls.maxCostMicrosPerDay, config: s.controls.config } };
}
