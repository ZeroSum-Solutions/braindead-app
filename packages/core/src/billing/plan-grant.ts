// Operator plan grants (PL-21..PL-24) and self-sign-up free-tier marker (PL-25, PL-27). Service role only.
import { hubPlanSchema, NotFound, ValidationFailed, type HubPlan } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { lockTenantPlan } from "./plan-gate.js";
import { has, one } from "./shared.js";

export const [PLAN_GRANT_NOTE_MAX, PLAN_GRANT_BY_MAX] = [200, 80] as const;
export interface PlanGrantState {
  readonly plan: HubPlan; readonly until: Date | null; readonly note: string; readonly grantedAt: Date; readonly grantedBy: string;
}
export interface PlanGrantChange { readonly before: PlanGrantState | null; readonly after: PlanGrantState | null }
interface GrantRow {
  granted_plan: HubPlan | null; granted_until: Date | null; grant_note: string | null; granted_at: Date | null; granted_by: string | null;
}
export async function readPlanGrant(tx: Transaction, tenantId: string): Promise<PlanGrantState | null> {
  const r = await one<GrantRow>(tx,
    "SELECT granted_plan, granted_until, grant_note, granted_at, granted_by FROM tenant_plans WHERE tenant_id=$1", [tenantId]);
  return r?.granted_plan != null
    ? { plan: r.granted_plan, until: r.granted_until, note: r.grant_note!, grantedAt: r.granted_at!, grantedBy: r.granted_by! } : null;
}
const lockGrantTarget = async (tx: Transaction, tenantId: string) => {
  if (!(await has(tx, "SELECT 1 FROM tenants WHERE tenant_id=$1", [tenantId]))) throw new NotFound();
  await lockTenantPlan(tx, tenantId);
  return readPlanGrant(tx, tenantId);
};
const cleanText = (v: string, label: string, max: number) => {
  const t = v.trim();
  if (t.length < 1 || t.length > max) throw new ValidationFailed(`${label} must be 1 to ${max} characters`);
  return t;
};
/** PL-21, PL-24: sets/replaces a grant with an operator's under the plan lock; `until` must follow `now`. */
export async function setPlanGrant(tx: Transaction, i: {
  readonly tenantId: string; readonly plan: HubPlan; readonly until: Date | null;
  readonly note: string; readonly by: string; readonly now: Date;
}): Promise<PlanGrantChange> {
  const plan = hubPlanSchema.safeParse(i.plan);
  if (!plan.success) throw new ValidationFailed("The plan must be solo, studio or pro");
  const [note, by] = [cleanText(i.note, "The note", PLAN_GRANT_NOTE_MAX), cleanText(i.by, "The operator name", PLAN_GRANT_BY_MAX)];
  if (i.until !== null && i.until.getTime() <= i.now.getTime()) throw new ValidationFailed("The end of a grant must be in the future");
  const before = await lockGrantTarget(tx, i.tenantId);
  await tx.query(`INSERT INTO tenant_plans (tenant_id, granted_plan, granted_until, grant_note, granted_at, granted_by, created_at,
      updated_at) VALUES ($1,$2,$3,$4,$5,$6,$5,$5) ON CONFLICT (tenant_id) DO UPDATE SET granted_plan=EXCLUDED.granted_plan,
      granted_until=EXCLUDED.granted_until, grant_note=EXCLUDED.grant_note, granted_at=EXCLUDED.granted_at,
      granted_by=EXCLUDED.granted_by, tester_code_id=NULL, updated_at=EXCLUDED.updated_at`, [i.tenantId, plan.data, i.until, note, i.now, by]);
  return { before, after: await readPlanGrant(tx, i.tenantId) };
}
/** PL-24: clears the tenant's grant, ended or not. */
export async function clearPlanGrant(tx: Transaction, i: { readonly tenantId: string; readonly now: Date }): Promise<PlanGrantChange> {
  const before = await lockGrantTarget(tx, i.tenantId);
  if (before !== null) await tx.query(`UPDATE tenant_plans SET granted_plan=NULL, granted_until=NULL, grant_note=NULL,
    granted_at=NULL, granted_by=NULL, tester_code_id=NULL, updated_at=$2 WHERE tenant_id=$1`, [i.tenantId, i.now]);
  return { before, after: await readPlanGrant(tx, i.tenantId) };
}
/** PL-27: marks a self-signed-up tenant as free without touching existing plan/grant columns. Idempotent. */
export async function markSelfSignup(tx: Transaction, i: { readonly tenantId: string; readonly now: Date }): Promise<void> {
  if (!Number.isFinite(i.now.getTime())) throw new ValidationFailed("Invalid time");
  await lockTenantPlan(tx, i.tenantId);
  await tx.query(`INSERT INTO tenant_plans (tenant_id, free_tier, created_at, updated_at) VALUES ($1, true, $2, $2)
    ON CONFLICT (tenant_id) DO UPDATE SET free_tier=true, updated_at=EXCLUDED.updated_at WHERE NOT tenant_plans.free_tier`,
  [i.tenantId, i.now]);
}
