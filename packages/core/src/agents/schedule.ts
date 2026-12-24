// M6 scheduled runs (agents.md G-13, G-16). Service-role reads.
import type { AgentKind, TemplatedKind } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { MODEL_AGENT_KINDS, STANDING_COLUMNS, planStanding, type PlanStandingRow } from "../billing/plan-gate.js";
import { SETTINGS_COLUMNS, controlsFromRow, gate, readGlobalKilled, type SettingsRow } from "./controls.js";
import { followUpRunId } from "./runner.js";
import { qRows } from "./shared.js";

export const scheduledRunKey = (slot: string) => `schedule:${slot}`;
export const scheduledKindRunKey = (kind: TemplatedKind, slot: string) => `schedule:${kind}:${slot}`;
export const scheduleSlot = (now: Date, slotMinutes: number) =>
  new Date(Math.floor(now.getTime() / (slotMinutes * 60_000)) * slotMinutes * 60_000).toISOString();
export interface DueFollowUpTenants { readonly globalKilled: boolean; readonly tenantIds: readonly string[] }

async function dueTenants(tx: Transaction, kind: AgentKind, now: Date, key: string): Promise<DueFollowUpTenants> {
  if (await readGlobalKilled(tx, false)) return { globalKilled: true, tenantIds: [] };
  const agentFilter = kind === "inquiry_followup" ? "" : " AND r.agent = s.agent_kind";
  let rows = (await qRows<SettingsRow & { tenant_id: string }>(tx,
    `SELECT s.tenant_id, ${SETTINGS_COLUMNS} FROM agent_settings s
      WHERE s.agent_kind = $1 AND s.enabled AND s.killed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_stops t WHERE t.tenant_id = s.tenant_id AND t.stopped)
      ORDER BY (SELECT max(r.started_at) FROM agent_runs r WHERE r.tenant_id = s.tenant_id${agentFilter}) ASC NULLS FIRST, s.tenant_id`,
    [kind])).filter((r) => gate(controlsFromRow(r, kind), false, now) === null);
  if (rows.length) {
    const plans = new Map((await qRows<PlanStandingRow & { tenant_id: string }>(tx,
      `SELECT tenant_id, ${STANDING_COLUMNS} FROM tenant_plans WHERE tenant_id = ANY($1::uuid[])`,
      [rows.map((r) => r.tenant_id)])).map((r) => [r.tenant_id, r]));
    // PL-8 refuses every run of a read-only tenant; PL-28 refuses a model-assisted kind on a plan without AI drafting.
    rows = rows.filter((r) => {
      const s = planStanding(plans.get(r.tenant_id), now);
      return !s.readOnly && (s.limits?.modelAgents !== false || !MODEL_AGENT_KINDS.has(kind));
    });
  }
  if (!rows.length) return { globalKilled: false, tenantIds: [] };
  const ended = new Set((await qRows<{ tenant_id: string }>(tx,
    "SELECT tenant_id FROM agent_runs WHERE id = ANY($1::uuid[]) AND status <> 'running'",
    [rows.map((r) => followUpRunId(r.tenant_id, key))])).map((r) => r.tenant_id));
  return { globalKilled: false, tenantIds: rows.map((r) => r.tenant_id).filter((id) => !ended.has(id)) };
}

export const dueFollowUpTenants = (tx: Transaction, now: Date, slot: string) =>
  dueTenants(tx, "inquiry_followup", now, scheduledRunKey(slot));
export const dueKindTenants = (tx: Transaction, kind: TemplatedKind, now: Date, slot: string) =>
  dueTenants(tx, kind, now, scheduledKindRunKey(kind, slot));

export interface StalledRun { readonly tenantId: string; readonly runId: string; readonly agentKind: AgentKind }
export const stalledRuns = async (tx: Transaction, now: Date, stallAfterMs: number, limit = 100): Promise<StalledRun[]> =>
  (await qRows<{ tenant_id: string; id: string; agent: AgentKind }>(tx,
    `SELECT tenant_id, id, agent FROM agent_runs r WHERE status='running' AND started_at < $1
      AND NOT EXISTS (SELECT 1 FROM agent_tasks t WHERE t.tenant_id=r.tenant_id AND t.input->>'runId'=r.id::text
        AND t.status='claimed' AND t.lease_expires_at > $3)
     ORDER BY started_at, id LIMIT $2`, [new Date(now.getTime() - stallAfterMs), limit, now])).map((r) => ({ tenantId: r.tenant_id, runId: r.id, agentKind: r.agent }));
