// PL-8/PL-21/PL-25/PL-27 plan gate and advisory locks. Imports nothing from the action layer.
import {
  ALERT_DEVICE_REMOVE_ACTION, CANCEL_BOOKING_ACTION, companyDailyBudgetMicros, CONFIRMATION_SEND_ACTION, Conflict, EMAIL_ALLOWANCE_WINDOW_DAYS,
  ENTITLED_PLAN_STATUSES, EXPORT_START_ACTION, FREE_PLAN_LIMITS, FREE_SITE_PUBLISHES_PER_DAY, MESSAGE_SEND_REQUESTED, PLAN_CATALOG,
  PLAN_CHECKOUT_CREATE_ACTION, PLAN_SITE_PUBLISHES_PER_DAY, planModelCapMicros, REMINDER_QUEUE_ACTION, REVIEW_QUEUE_ACTION,
  TESTER_CODE_REDEEM_ACTION,
  type HubPlan, type PlanLimits, type PlanStatus,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj } from "../common.js";
import { DAY_MS, one } from "./shared.js";

const planLock = (prefix: string, shared = false) => (tx: Transaction, tid: string) =>
  tx.query(`SELECT pg_advisory_xact_lock${shared ? "_shared" : ""}(hashtextextended('${prefix}:' || $1::uuid::text, 0))`, [tid]);
// Postgres UUID spelling ensures mixed-case variants take the same lock.
export const lockTenantPlan = planLock("plan");
export const lockTenantPlanShared = planLock("plan", true);
/** Separate from plan lock so sends never wait on Stripe reads; always acquired after plan lock. */
export const lockTenantEmails = planLock("plan-email");
/** agents.md G-22: one reservation at a time per company. Always acquired after the plan lock and before any settings row. */
export const lockTenantModelBudget = planLock("model-budget");

export interface PlanGrantColumns { readonly granted_plan: HubPlan | null; readonly granted_until: Date | null }
export const GRANT_COLUMNS = "granted_plan, granted_until";
export interface PlanStandingRow extends PlanGrantColumns {
  readonly plan: HubPlan | null; readonly status: PlanStatus; readonly extra_connections: number;
  readonly read_only_after: Date | null; readonly free_tier: boolean;
}
export const STANDING_COLUMNS = `plan, status, extra_connections, read_only_after, free_tier, ${GRANT_COLUMNS}`;
export type PlanSource = "grant" | "plan" | "free" | "comped";
export interface PlanStanding {
  readonly source: PlanSource; readonly plan: HubPlan | null; readonly limits: PlanLimits | null; readonly readOnly: boolean;
}
export const activeGrant = (row: PlanGrantColumns | null | undefined, now: Date): HubPlan | null =>
  row && row.granted_plan !== null && (row.granted_until === null || row.granted_until.getTime() > now.getTime())
    ? row.granted_plan : null;

/** On trial, active or in the grace period: the provider's plan is in force. */
const entitledStatus = (row: PlanStandingRow) => (ENTITLED_PLAN_STATUSES as readonly string[]).includes(row.status);

/** Priority: active grant > lapsed free_tier (never read-only) > entitled/non-free plan > free > comped. */
export function planStanding(row: PlanStandingRow | null | undefined, now: Date): PlanStanding {
  const granted = activeGrant(row, now);
  if (granted) return { source: "grant", plan: granted, limits: { ...PLAN_CATALOG[granted].limits }, readOnly: false };
  if (!row) return { source: "comped", plan: null, limits: null, readOnly: false };
  const lapsed = row.read_only_after !== null && row.read_only_after.getTime() <= now.getTime();
  if (lapsed && row.free_tier) return { source: "free", plan: null, limits: { ...FREE_PLAN_LIMITS }, readOnly: false };
  if (row.plan !== null && (!row.free_tier || entitledStatus(row))) {
    const base = PLAN_CATALOG[row.plan].limits;
    return { source: "plan", plan: row.plan, readOnly: lapsed,
      limits: { ...base, managedConnections: base.managedConnections + row.extra_connections } };
  }
  return row.free_tier ? { source: "free", plan: null, limits: { ...FREE_PLAN_LIMITS }, readOnly: false }
    : { source: "comped", plan: null, limits: null, readOnly: lapsed };
}
export const planLimits = (row: PlanStandingRow | null | undefined, now: Date) => planStanding(row, now).limits;
export const isReadOnly = (row: PlanStandingRow | null | undefined, now: Date) => planStanding(row, now).readOnly;
export const SITE_PUBLISH_ACTION = "site.release.publish";
export const sitePublishLimit = (row: PlanStandingRow | null | undefined, now: Date): number | null => {
  const s = planStanding(row, now);
  return s.plan ? PLAN_SITE_PUBLISHES_PER_DAY[s.plan] : s.source === "free" ? FREE_SITE_PUBLISHES_PER_DAY : null;
};
export const MODEL_AGENT_KINDS: ReadonlySet<string> = new Set(["inquiry_followup"]);

const readPlanRow = (tx: Transaction, tid: string) =>
  one<PlanStandingRow>(tx, `SELECT ${STANDING_COLUMNS} FROM tenant_plans WHERE tenant_id=$1`, [tid]);
const readOnlyRefusal = () => new Conflict(
  "The plan has ended or its payment failed; the business is read-only until billing is fixed", { reason: "plan_read_only" });
const limitRefusal = (resource: keyof PlanLimits, limit: number, used: number) =>
  new Conflict("The plan's limit is reached; choose a bigger plan", { reason: "plan_limit", resource, limit, used });

export async function planModelCap(tx: Transaction, tid: string, kind: string, now: Date): Promise<number | null> {
  const row = await readPlanRow(tx, tid);
  if (!row) return null;
  const s = planStanding(row, now);
  return s.readOnly ? 0 : !s.limits ? null : (!s.limits.modelAgents && MODEL_AGENT_KINDS.has(kind) ? 0 : planModelCapMicros(s.limits));
}
/** agents.md G-22: what all agents of the company may spend on model calls in 24 hours. */
export function companyBudgetMicros(row: PlanStandingRow | null | undefined, now: Date): number {
  const s = planStanding(row, now);
  return s.readOnly ? 0 : companyDailyBudgetMicros(s.plan ?? (s.source === "free" ? "free" : "comped"));
}
export const companyBudget = async (tx: Transaction, tid: string, now: Date): Promise<number> =>
  companyBudgetMicros(await readPlanRow(tx, tid), now);
async function enforceSitePublishLimit(tx: Transaction, tid: string, row: PlanStandingRow | undefined, now: Date) {
  const limit = sitePublishLimit(row, now);
  if (limit === null) return;
  const used = (await one<{ used: number }>(tx,
    "SELECT count(*)::int AS used FROM site_releases WHERE tenant_id=$1 AND created_at > $2::timestamptz",
    [tid, new Date(now.getTime() - DAY_MS)]))!.used;
  if (used >= limit) throw new Conflict("The plan's daily publish limit is reached; try again later or choose a bigger plan",
    { reason: "plan_limit", resource: "sitePublishesPerDay", limit, used });
}
export async function assertSitePublishRoom(tx: Transaction, tid: string, now: Date): Promise<void> {
  const row = await readPlanRow(tx, tid);
  if (row && isReadOnly(row, now)) throw readOnlyRefusal();
  await enforceSitePublishLimit(tx, tid, row, now);
}

export const READ_ONLY_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  PLAN_CHECKOUT_CREATE_ACTION, "wallet.topup.create", "suppression.record", "sms.status.record", "sms.reply.record",
  "voice.call.record", "voice.voicemail.record", "transcription.job.complete", "transcription.job.fail", "catalog.intake.result",
  "catalog.intake.fail", "media.variant.stage", "media.variant.fail", "agent.kill", "agent.kind.kill", "browser.kill",
  "agent.run.finish", "agent.run.stall", "agent.kind.run.finish", "agent.cost.warn", "member.remove", "connection.disconnect",
  "calendar.google.disconnect", "automation.token.revoke", "approval.reject", "approval.revoke", "inbox.reply.discard",
  "outreach.campaign.pause", "outreach.prospect.stop", "outreach.mailbox.disconnect", "booking.self_cancel", "inbound.email.receive",
  "agent.task.expire", "agent.task.complete", "agent.task.fail", "agent.task.wait", "agent.task.settle", "agent.task.cancel", "agent.tenant.stop", "agent.send.discard",
  ALERT_DEVICE_REMOVE_ACTION,
  EXPORT_START_ACTION,
]);
const COUNTED: Readonly<Record<string, { resource: keyof PlanLimits; count: string }>> = {
  "member.invite": { resource: "seats", count: "SELECT count(*)::int AS used FROM tenant_members WHERE tenant_id=$1" },
  "connection.connect": { resource: "managedConnections",
    count: "SELECT count(*)::int AS used FROM connections WHERE tenant_id=$1 AND status <> 'disconnected' AND tier <> 'native'" },
  "automation.token.create": { resource: "automationTokens", count: "SELECT count(*)::int AS used FROM automation_tokens"
    + " WHERE tenant_id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)" },
  "tenant.template.apply": { resource: "bookableResources",
    count: "SELECT count(*)::int AS used FROM booking_resources WHERE tenant_id=$1" },
};
const MODEL_ALWAYS: ReadonlySet<string> = new Set(["agent.run.start", "agent.followup.draft", "agent.resume"]);
const EMAIL_SENDING: ReadonlySet<string> = new Set(["inbox.reply.send", REMINDER_QUEUE_ACTION, REVIEW_QUEUE_ACTION]);
const EMAIL_NOTICE: ReadonlySet<string> = new Set([CONFIRMATION_SEND_ACTION, CANCEL_BOOKING_ACTION]);
const startsModelAgent = (actionType: string, payload: unknown): boolean => {
  if (MODEL_ALWAYS.has(actionType)) return true;
  const f = asObj(payload);
  if (actionType === "agent.settings.update") return f?.enabled === true;
  const isModel = typeof f?.agentKind === "string" && MODEL_AGENT_KINDS.has(f.agentKind);
  return isModel && ((actionType === "agent.kind.settings.update" && f?.enabled === true) || actionType === "agent.kind.resume");
};
/** Lock order: plan lock (exclusive or shared), then email lock. Taken before reading clock in dispatcher. */
export async function lockForGates(tx: Transaction, tid: string, actionType: string, payload?: unknown) {
  if (COUNTED[actionType] !== undefined || actionType === SITE_PUBLISH_ACTION || actionType === TESTER_CODE_REDEEM_ACTION)
    await lockTenantPlan(tx, tid);
  else if (startsModelAgent(actionType, payload)) await lockTenantPlanShared(tx, tid);
  if (EMAIL_SENDING.has(actionType)) await lockTenantEmails(tx, tid);
}
export async function planGate(tx: Transaction, tid: string, actionType: string, now: Date, payload?: unknown): Promise<void> {
  await lockForGates(tx, tid, actionType, payload);
  const row = await readPlanRow(tx, tid);
  if (!row) return;
  const s = planStanding(row, now);
  if (s.readOnly && !READ_ONLY_ALLOWED_ACTIONS.has(actionType)) throw readOnlyRefusal();
  if (actionType === SITE_PUBLISH_ACTION) await enforceSitePublishLimit(tx, tid, row, now);
  if (!s.limits) return;
  if (!s.limits.modelAgents && startsModelAgent(actionType, payload)) throw limitRefusal("modelAgents", 0, 0);
  const c = COUNTED[actionType];
  if (!c) return;
  const limit = s.limits[c.resource] as number;
  const used = (await one<{ used: number }>(tx, c.count, c.count.includes("$2") ? [tid, now] : [tid]))!.used;
  if (used >= limit) throw limitRefusal(c.resource, limit, used);
}
export const emailsQueued = async (tx: Transaction, tid: string, now: Date): Promise<number> =>
  (await one<{ used: number }>(tx, `SELECT count(*)::int AS used FROM outbox WHERE tenant_id=$1 AND event_type=$2
    AND created_at > $3::timestamptz AND payload->>'channel' = 'email'`,
  [tid, MESSAGE_SEND_REQUESTED, new Date(now.getTime() - EMAIL_ALLOWANCE_WINDOW_DAYS * DAY_MS)]))!.used;
export async function emailAllowanceGate(
  tx: Transaction, tid: string, actionType: string, event: { readonly type: string; readonly payload: unknown } | undefined, now: Date,
): Promise<void> {
  if (!event || event.type !== MESSAGE_SEND_REQUESTED) return;
  if (asObj(event.payload)?.channel !== "email" || EMAIL_NOTICE.has(actionType)) return;
  await lockTenantEmails(tx, tid);
  const limits = planLimits(await readPlanRow(tx, tid), now);
  if (!limits) return;
  const used = await emailsQueued(tx, tid, now);
  if (used >= limits.emailsPerMonth) throw limitRefusal("emailsPerMonth", limits.emailsPerMonth, used);
}
/** delivery.md D-5: whether the plan in force pays for this queued email, by its own place in the 30-day count above. */
export async function planCoversEmail(tx: Transaction, tid: string, outboxId: string, now: Date): Promise<boolean> {
  const row = await readPlanRow(tx, tid), s = planStanding(row, now);
  if (!row || !s.limits || s.readOnly) return false;
  if (s.source === "plan" && !entitledStatus(row)) return false;
  const place = await one<{ before: number }>(tx, `SELECT (SELECT count(*)::int FROM outbox o WHERE o.tenant_id=own.tenant_id
      AND o.event_type=$3 AND o.payload->>'channel'='email' AND o.created_at > own.created_at - make_interval(secs => $4)
      AND (o.created_at, o.seq) < (own.created_at, own.seq)) AS before
    FROM outbox own WHERE own.tenant_id=$1 AND own.id=$2`,
  [tid, outboxId, MESSAGE_SEND_REQUESTED, EMAIL_ALLOWANCE_WINDOW_DAYS * DAY_MS / 1000]);
  return place !== undefined && place.before < s.limits.emailsPerMonth;
}
