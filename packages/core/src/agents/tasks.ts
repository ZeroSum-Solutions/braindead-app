// Durable agent tasks (agents.md G-23..G-27). Lock order: global switch -> tenant stop -> task row -> approval. The clock is read after the locks.
import {
  Conflict, SEAT_CATALOG, TASK_CANCEL_ACTION, TASK_CATALOG, TASK_CLAIM_ACTION, TASK_COMPLETE_ACTION, TASK_EXPIRE_ACTION,
  TASK_FAIL_ACTION, TASK_QUEUE_ACTION, TASK_SETTLE_ACTION, TASK_WAIT_ACTION, TenantDenied, ValidationFailed, agentTaskTypeSchema,
  cancelTaskCommandSchema, claimTaskCommandSchema, completeTaskCommandSchema, expireTaskCommandSchema, failTaskCommandSchema,
  queueTaskCommandSchema, settleTaskCommandSchema, taskRetryDelay, waitTaskCommandSchema,
  type ActionBinding, type ActionCommand, type AgentTask, type AgentTaskStatus, type AgentTaskType, type Seat, type TaskFailure,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { loadApproval, standing } from "../approvals/records.js";
import { STANDING_COLUMNS, isReadOnly, type PlanStandingRow } from "../billing/plan-gate.js";
import { leaseLost } from "../automation/worker-loop.js";
import { parseOrFail } from "../crm/rows.js";
import { derivedId } from "../edge/ids.js";
import { requireMember } from "../members/access.js";
import { readGlobalKilled } from "./controls.js";
import { agentActorId, seatActorId } from "./principals.js";
import { iso, qOne, qRows, resolveNew } from "./shared.js";
import { readTenantStopped, requireAgentsRunning } from "./stop.js";

interface TaskRow {
  id: string; seat: Seat; task_type: AgentTaskType; input: Record<string, string>; status: AgentTaskStatus; requested_by: string;
  on_behalf_of: string | null; attempts: number; next_attempt_at: Date; lease_token: string | null; lease_expires_at: Date | null;
  approval_id: string | null; failure_counts: Partial<Record<TaskFailure, number>>; last_failure: TaskFailure | null;
  result: AgentTask["result"]; created_at: Date; finished_at: Date | null;
}
const COLS = `id, seat, task_type, input, status, requested_by, on_behalf_of, attempts, next_attempt_at, lease_token,
  lease_expires_at, approval_id, failure_counts, last_failure, result, created_at, finished_at`;
const taskRow = (tx: Transaction, tid: string, id: string, lock = false) =>
  qOne<TaskRow>(tx, `SELECT ${COLS} FROM agent_tasks WHERE tenant_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`, [tid, id]);
const view = (r: TaskRow): AgentTask => ({
  id: r.id, seat: r.seat, type: r.task_type, input: r.input, status: r.status, requestedBy: r.requested_by,
  onBehalfOf: r.on_behalf_of, attempt: r.attempts, nextAttemptAt: r.next_attempt_at.toISOString(),
  leaseExpiresAt: iso(r.lease_expires_at), approvalId: r.approval_id, lastFailure: r.last_failure, result: r.result,
  createdAt: r.created_at.toISOString(), finishedAt: iso(r.finished_at),
});
export const loadTask = async (tx: Transaction, tid: string, id: string): Promise<AgentTask | null> => {
  const r = await taskRow(tx, tid, id);
  return r ? view(r) : null;
};

interface Step<P> { readonly tx: Transaction; readonly tid: string; readonly row: TaskRow; readonly p: P; readonly now: Date; readonly clock: () => Date }
type Parser<P> = { safeParse(v: ActionCommand): { success: true; data: { payload: P } } | { success: false; error: { message: string } } };
/** An action that names an approval counts as its execution, and a step of a task executes none. */
const refuseApproval = async (tx: Transaction, { tenantId, approvalReference: { id } }: ActionBinding) => {
  if (await loadApproval(tx, tenantId, id)) throw new TenantDenied("A task step cannot run an approval");
};
const bySeat = (tid: string, row: TaskRow) => seatActorId(tid, row.seat);
/** Locks the row, proves the caller is the principal this step belongs to, then runs it. */
const step = <P extends { taskId: string }>(
  schema: Parser<P>, run: (s: Step<P>) => Promise<unknown>,
  who: (tid: string, row: TaskRow) => string = bySeat, gate?: (tx: Transaction, tid: string) => Promise<void>,
): ActionHandler => ({
  async resolveTarget(tx, t) {
    if (t.type !== "agent_task") throw new ValidationFailed("Agent task actions require an agent_task target");
    return (await taskRow(tx, t.tenantId, t.id)) ? { tenantId: t.tenantId, type: t.type, id: t.id } : null;
  },
  async handle({ tx, command, binding, clock }) {
    const { payload: p } = parseOrFail(schema, command), tid = binding.tenantId;
    await refuseApproval(tx, binding);
    await gate?.(tx, tid);
    const row = await taskRow(tx, tid, p.taskId, true);
    if (!row || who(tid, row) !== binding.actorId) throw new TenantDenied();
    await run({ tx, tid, row, p, now: clock(), clock });
    return { result: (await loadTask(tx, tid, p.taskId))! };
  },
});
const move = ({ tx, tid, row, now }: Omit<Step<unknown>, "p" | "clock">, status: AgentTaskStatus, sets: Record<string, unknown> = {}) => {
  const all: Record<string, unknown> = { status, lease_token: null, lease_expires_at: null, updated_at: now,
    finished_at: status === "done" || status === "failed" || status === "cancelled" ? now : null, ...sets };
  return tx.query(`UPDATE agent_tasks SET ${Object.keys(all).map((c, i) => `${c}=$${i + 3}`).join(", ")} WHERE tenant_id=$1 AND id=$2`,
    [tid, row.id, ...Object.values(all)]);
};
/** G-25: a step of one claim needs its token, and only until the lease ends. */
const requireLease = ({ row, now }: Step<unknown>, token: string) => {
  if (row.status !== "claimed" || row.lease_token !== token || row.lease_expires_at! <= now) throw leaseLost();
};
export const taskIdFor = (tid: string, key: string) => derivedId(tid, key, "agent_task");
export const runTaskKey = (runId: string) => `run:${runId}`;
/** G-29: work done under a claim goes on only while the claim holds. */
export async function requireClaim(tx: Transaction, tid: string, taskId: string, leaseToken: string, now: Date) {
  const row = await taskRow(tx, tid, taskId, false);
  if (row?.status !== "claimed" || row.lease_token !== leaseToken || row.lease_expires_at! <= now) throw leaseLost();
}
/** G-16, G-29: refuses while a worker has the run. The task is locked before the run, as in the tenant stop, so no claim comes in between. */
export async function requireRunUnheld(tx: Transaction, tid: string, runId: string, clock: () => Date) {
  const row = await qOne<TaskRow>(tx, `SELECT ${COLS} FROM agent_tasks WHERE tenant_id=$1 AND id=$2 FOR SHARE`, [tid, taskIdFor(tid, runTaskKey(runId))]);
  if (row?.status === "claimed" && row.lease_expires_at! > clock()) throw new Conflict("A worker has this run", { reason: "lease_active" });
}
/** G-26: back to queued, or failed once this type has happened too often. */
const failed = (s: Step<unknown>, failure: TaskFailure) => {
  const n = (s.row.failure_counts[failure] ?? 0) + 1, delay = taskRetryDelay(failure, n);
  return move(s, delay === null ? "failed" : "queued", {
    last_failure: failure, failure_counts: JSON.stringify({ ...s.row.failure_counts, [failure]: n }),
    ...(delay === null ? {} : { next_attempt_at: new Date(s.now.getTime() + delay) }),
  });
};
const INPUT_TABLES = { contactId: "crm_contacts", intakeItemId: "intake_items", bookingId: "bookings", connectionId: "connections" };

export const agentTaskHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TASK_QUEUE_ACTION]: {
    resolveTarget: (tx, t) => resolveNew(tx, t, "agent_task", "Agent task actions require an agent_task target", taskRow,
      "The task ID is already in use"),
    async handle({ tx, command, binding, now }) {
      const { payload: p } = parseOrFail(queueTaskCommandSchema, command), tid = binding.tenantId, type = TASK_CATALOG[p.type];
      if (binding.actorId !== seatActorId(tid, type.queuedBy)) throw new TenantDenied();
      await refuseApproval(tx, binding);
      await requireAgentsRunning(tx, tid);
      if (p.onBehalfOf) await requireMember(tx, tid, p.onBehalfOf, null);
      const input = parseOrFail(type.input, p.input);
      for (const [key, table] of Object.entries(INPUT_TABLES))
        if (input[key] && !(await qOne(tx, `SELECT 1 FROM ${table} WHERE tenant_id=$1 AND id=$2`, [tid, input[key]]))) throw new TenantDenied();
      await tx.query(`INSERT INTO agent_tasks (tenant_id, id, seat, task_type, input, requested_by, on_behalf_of, next_attempt_at,
        created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8)`,
      [tid, p.taskId, type.seat, p.type, JSON.stringify(input), binding.actorId, p.onBehalfOf, now]);
      return { result: (await loadTask(tx, tid, p.taskId))! };
    },
  },
  [TASK_CLAIM_ACTION]: step(claimTaskCommandSchema, async (s) => {
    if (s.row.status !== "queued" || s.row.next_attempt_at > s.now)
      throw new Conflict("The task cannot be claimed now", { reason: "task_not_claimable" });
    await move(s, "claimed", { attempts: s.row.attempts + 1, lease_token: s.p.leaseToken,
      lease_expires_at: new Date(s.now.getTime() + s.p.leaseMs) });
  }, bySeat, async (tx, tid) => {
    if (await readGlobalKilled(tx, true)) throw new Conflict("The agents are stopped", { reason: "global_killed" });
    await requireAgentsRunning(tx, tid);
  }),
  [TASK_EXPIRE_ACTION]: step(expireTaskCommandSchema, async (s) => {
    if (s.row.status !== "claimed" || s.row.attempts !== s.p.attempt) throw leaseLost();
    if (s.row.lease_expires_at! > s.now) throw new Conflict("The lease has not ended", { reason: "lease_active" });
    await failed(s, "lease_expired");
  }),
  [TASK_COMPLETE_ACTION]: step(completeTaskCommandSchema, async (s) => {
    requireLease(s, s.p.leaseToken);
    await move(s, "done", { result: JSON.stringify(parseOrFail(TASK_CATALOG[s.row.task_type].result, s.p.result)) });
  }),
  [TASK_FAIL_ACTION]: step(failTaskCommandSchema, async (s) => {
    requireLease(s, s.p.leaseToken);
    await failed(s, s.p.failure);
  }),
  // G-24: the proposal must come from this seat, so a task cannot wait on someone else's approval.
  [TASK_WAIT_ACTION]: step(waitTaskCommandSchema, async (s) => {
    requireLease(s, s.p.leaseToken);
    const approval = await loadApproval(s.tx, s.tid, s.p.approvalId), { seat } = s.row;
    const own = [seatActorId(s.tid, seat), ...SEAT_CATALOG[seat].agentKinds.map((k) => agentActorId(s.tid, k))];
    if (!approval || !own.includes(approval.requested_by)) throw new TenantDenied();
    await move(s, "waiting_approval", { approval_id: approval.id });
    // The stop's lock first: approving takes it while it holds the approval, which this step locks after its task.
  }, bySeat, async (tx, tid) => { await readTenantStopped(tx, tid, true); }),
  // The approval record decides, never the caller. Locked first, then read: a send that is committing holds it shared.
  [TASK_SETTLE_ACTION]: step(settleTaskCommandSchema, async (s) => {
    if (s.row.status !== "waiting_approval") throw new Conflict("The task waits for no approval", { reason: "task_not_waiting" });
    await loadApproval(s.tx, s.tid, s.row.approval_id!, "update");
    const at = { ...s, now: s.clock() }, approval = (await loadApproval(s.tx, s.tid, s.row.approval_id!))!, state = standing(approval, at.now);
    if (approval.executed_action_id) return move(at, "done");
    if (state === "pending" || state === "approved") throw new Conflict("The approval is still open", { reason: "approval_open" });
    return move(at, "cancelled");
  }),
  [TASK_CANCEL_ACTION]: step(cancelTaskCommandSchema, async (s) => {
    if (s.row.status !== "queued" && s.row.status !== "claimed")
      throw new Conflict("The task can no longer be cancelled", { reason: "task_not_cancellable" });
    await move(s, "cancelled");
  }, (_tid, row) => row.requested_by),
});

export interface TaskStep {
  readonly step: "expire" | "settle" | "claim"; readonly tenantId: string; readonly taskId: string;
  readonly seat: Seat; readonly type: AgentTaskType; readonly attempt: number;
}
/**
 * What a worker does next (service-role read; each step is re-checked under its row lock). Steps are taken in turn from each tenant,
 * oldest first, and claims that the global switch or a read-only plan would refuse are left out, so nobody's backlog hides others' work.
 */
export async function openTaskSteps(
  tx: Transaction, now: Date, { limit = 100, types = agentTaskTypeSchema.options }: { limit?: number; types?: readonly AgentTaskType[] } = {},
): Promise<TaskStep[]> {
  const claims = !(await readGlobalKilled(tx, false));
  const readOnly = !claims ? [] : (await qRows<PlanStandingRow & { tenant_id: string }>(tx, `SELECT tenant_id, ${STANDING_COLUMNS} FROM tenant_plans p
    WHERE EXISTS (SELECT 1 FROM agent_tasks t WHERE t.tenant_id=p.tenant_id AND t.status='queued' AND t.next_attempt_at <= $1)`, [now]))
    .filter((r) => isReadOnly(r, now)).map((r) => r.tenant_id);
  return (await qRows<{ step: TaskStep["step"]; tenant_id: string; id: string; seat: Seat; task_type: AgentTaskType; attempts: number }>(tx,
    `SELECT s.* FROM (SELECT 'claim' AS step, tenant_id, id, seat, task_type, attempts, next_attempt_at AS due FROM agent_tasks
       WHERE status='queued' AND next_attempt_at <= $1 AND $3 AND tenant_id <> ALL($4::uuid[]) AND task_type = ANY($5::text[])
     UNION ALL SELECT 'expire', tenant_id, id, seat, task_type, attempts, lease_expires_at FROM agent_tasks
       WHERE status='claimed' AND lease_expires_at <= $1
     UNION ALL SELECT 'settle', t.tenant_id, t.id, t.seat, t.task_type, t.attempts, t.updated_at FROM agent_tasks t
       JOIN approvals a ON a.tenant_id=t.tenant_id AND a.id=t.approval_id
       WHERE t.status='waiting_approval' AND (a.status IN ('rejected','revoked') OR a.expires_at <= $1 OR EXISTS (SELECT 1 FROM actions x
         WHERE x.tenant_id=a.tenant_id AND x.approval_reference IS NOT NULL AND ((x.approval_reference->>'id')::uuid)=a.id))) s
     ORDER BY row_number() OVER (PARTITION BY s.tenant_id ORDER BY s.due, s.id), s.due, s.id LIMIT $2`,
    [now, limit, claims, readOnly, types]))
    .map((r) => ({ step: r.step, tenantId: r.tenant_id, taskId: r.id, seat: r.seat, type: r.task_type, attempt: r.attempts }));
}
