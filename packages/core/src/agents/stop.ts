// The tenant stop (agents.md G-28, delivery.md D-12). One lock per tenant decides every race: the stop takes it exclusive;
// queueing agent work and the delivery worker's last check take it shared.
import {
  Conflict, HELD_SENDS_SHOWN, MESSAGE_SEND_REQUESTED, SEND_DISCARD_ACTION, SEND_RELEASE_ACTION, TENANT_RESUME_ACTION,
  TENANT_STOP_ACTION, TenantDenied, ValidationFailed, discardSendCommandSchema, releaseSendCommandSchema, resumeAgentsCommandSchema,
  stopAgentsCommandSchema, type AgentStopStatus, type HeldSend, type Permission, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { advisoryLock } from "../automation/worker-loop.js";
import { parseOrFail } from "../crm/rows.js";
import { requireMember } from "../members/access.js";
import { agentPrincipals } from "./principals.js";
import { closeRun, loadRun } from "./records.js";
import { iso, qOne, qRows, resolveSettings, staleRevision } from "./shared.js";

const stopLock = (tx: Transaction, tid: string, shared: boolean) => advisoryLock(tx, `agent-tenant-stop:${tid}`, shared);
interface StopRow { revision: number; stopped: boolean; stopped_at: Date; stopped_by: string; note: string | null }
const stopRow = (tx: Transaction, tid: string) => qOne<StopRow>(tx,
  "SELECT revision, stopped, stopped_at, stopped_by, note FROM agent_stops WHERE tenant_id=$1", [tid]);
export const readTenantStopped = async (tx: Transaction, tid: string, lock: boolean): Promise<boolean> => {
  if (lock) await stopLock(tx, tid, true);
  return (await stopRow(tx, tid))?.stopped ?? false;
};
/** Before agent work or an agent's send is queued, or a model is paid. The lock is held to the end, so a stop sees it or refuses it. */
export const requireAgentsRunning = async (tx: Transaction, tid: string): Promise<void> => {
  if (await readTenantStopped(tx, tid, true)) throw new Conflict("The agents of this business are stopped", { reason: "agents_stopped" });
};
/** D-12: the worker's last question before it commits to a provider call. */
export const sendHold = async (tx: Transaction, tid: string, messageId: string): Promise<"held" | "released" | "discarded" | null> => {
  await stopLock(tx, tid, true);
  const r = await qOne<{ decision: "released" | "discarded" | null }>(tx,
    "SELECT decision FROM agent_send_holds WHERE tenant_id=$1 AND message_id=$2", [tid, messageId]);
  return r ? r.decision ?? "held" : null;
};

/** An agent drafted this reply, or the one I-6 copied it from, word for word, when the customer's address changed. */
const agentReply = (tenant: string, reply: string, agents: string) => `EXISTS (SELECT 1 FROM inbox_replies r
  JOIN inbox_replies w ON w.tenant_id=r.tenant_id AND w.contact_id=r.contact_id AND w.subject=r.subject AND w.body=r.body
  WHERE r.tenant_id=${tenant} AND r.id=${reply} AND w.drafted_by = ANY(${agents}::uuid[]))`;
/** G-28: a stop holds what an agent asked to send, so a stopped tenant queues none of it. */
export const requireReplyRunning = async (tx: Transaction, tid: string, replyId: string): Promise<void> => {
  if (await qOne(tx, `SELECT 1 WHERE ${agentReply("$1", "$2", "$3")}`, [tid, replyId, agentPrincipals(tid)])) await requireAgentsRunning(tx, tid);
};

const view = (r: StopRow | undefined) => ({ stopped: r?.stopped ?? false, revision: r?.revision ?? 0,
  stoppedAt: r?.stopped ? iso(r.stopped_at) : null, stoppedBy: r?.stopped ? r.stopped_by : null, note: r?.stopped ? r.note : null });
const OPEN_HOLDS = `FROM agent_send_holds h JOIN outbox o ON o.tenant_id=h.tenant_id AND o.action_id=h.action_id
  LEFT JOIN message_deliveries d ON d.tenant_id=h.tenant_id AND d.message_id=h.message_id
  WHERE h.tenant_id=$1 AND h.decision IS NULL AND ((d.id IS NULL AND o.processed_at IS NULL) OR d.status IN ('pending','leased','uncertain'))`;
const stopResult = async (tx: Transaction, tid: string, cancelledTasks: number) => ({ result: { ...view(await stopRow(tx, tid)), cancelledTasks,
  ...(await qOne<{ heldSends: number; uncertainSends: number }>(tx, `SELECT count(*)::int AS "heldSends",
    (count(*) FILTER (WHERE d.outcome_unknown))::int AS "uncertainSends" ${OPEN_HOLDS}`, [tid]))! } });
export async function agentStopStatus(tx: Transaction, tid: string): Promise<AgentStopStatus> {
  const rows = await qRows<{ message_id: string; contact_id: string; channel: HeldSend["channel"]; subject: string | null; held_at: Date;
    uncertain: boolean; total: number }>(tx,
    `SELECT h.message_id, o.payload->>'contactId' AS contact_id, o.payload->>'channel' AS channel, o.payload->>'subject' AS subject, h.held_at,
        coalesce(d.outcome_unknown, false) AS uncertain, count(*) OVER ()::int AS total
      ${OPEN_HOLDS} ORDER BY h.held_at DESC, h.message_id LIMIT ${HELD_SENDS_SHOWN}`,
    [tid]);
  return { ...view(await stopRow(tx, tid)), heldCount: rows[0]?.total ?? 0, held: rows.map((r) => ({ messageId: r.message_id,
    contactId: r.contact_id, channel: r.channel, subject: r.subject, heldAt: r.held_at.toISOString(), uncertain: r.uncertain })) };
}

export const AGENT_STOP_PERMISSIONS: Readonly<Record<string, Permission>> = Object.freeze({
  [TENANT_STOP_ACTION]: "inbox.drafts", [TENANT_RESUME_ACTION]: "agents", [SEND_DISCARD_ACTION]: "inbox.drafts", [SEND_RELEASE_ACTION]: "approve",
});
const resolveTenant = (tx: Transaction, t: Target) =>
  resolveSettings(tx, t, "agent_settings", "Agent settings actions require an agent_settings target");
const decideHandler = (action: string, decision: "released" | "discarded"): ActionHandler => ({
  async resolveTarget(tx, t) {
    if (t.type !== "agent_send") throw new ValidationFailed("Held send actions require an agent_send target");
    return (await qOne(tx, "SELECT 1 FROM agent_send_holds WHERE tenant_id=$1 AND message_id=$2", [t.tenantId, t.id]))
      ? { tenantId: t.tenantId, type: t.type, id: t.id } : null;
  },
  async handle({ tx, command, binding, clock }) {
    const p = decision === "released" ? parseOrFail(releaseSendCommandSchema, command).payload : parseOrFail(discardSendCommandSchema, command).payload;
    const tid = binding.tenantId;
    await requireMember(tx, tid, binding.actorId, AGENT_STOP_PERMISSIONS[action]!);
    if (decision === "released") await requireAgentsRunning(tx, tid);
    const h = await qOne<{ decision: string | null; held_at: Date }>(tx,
      "SELECT decision, held_at FROM agent_send_holds WHERE tenant_id=$1 AND message_id=$2 FOR UPDATE", [tid, p.messageId]);
    if (!h) throw new TenantDenied();
    // Nothing moves a held delivery's outcome from known to unknown, so this read cannot go stale.
    const d = await qOne<{ status: string; outcome_unknown: boolean }>(tx,
      "SELECT status, outcome_unknown FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [tid, p.messageId]);
    if (h.decision !== null || (d && !["pending", "leased", "uncertain"].includes(d.status)))
      throw new Conflict("The message is not held", { reason: "not_held" });
    if (h.held_at.getTime() !== Date.parse(p.heldAt))
      throw new Conflict("The message was held again since this decision was made", { reason: "hold_changed" });
    if (decision === "released" && d?.outcome_unknown)
      throw new Conflict("This message may already have been sent, so it is never sent again", { reason: "outcome_unknown" });
    const now = clock();
    // A hold has no end, so a reminder may outlive its appointment.
    if (decision === "released" && (await qOne(tx, `SELECT 1 FROM agent_decisions d JOIN bookings b ON b.tenant_id=d.tenant_id AND b.id=d.subject_id
      WHERE d.tenant_id=$1 AND d.message_id=$2 AND d.agent_kind='appointment_reminder' AND (b.status<>'confirmed' OR b.starts_at <= $3)`,
    [tid, p.messageId, now]))) throw new Conflict("The appointment is over or cancelled", { reason: "booking_over" });
    await tx.query("UPDATE agent_send_holds SET decision=$3, decided_at=$4, decided_by=$5 WHERE tenant_id=$1 AND message_id=$2",
      [tid, p.messageId, decision, now, binding.actorId]);
    return { result: { messageId: p.messageId, decision, decidedAt: now.toISOString() } };
  },
});

export const agentStopHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [TENANT_STOP_ACTION]: {
    resolveTarget: resolveTenant,
    async handle({ tx, command, binding, clock }) {
      const { payload: p } = parseOrFail(stopAgentsCommandSchema, command), tid = binding.tenantId;
      await requireMember(tx, tid, binding.actorId, AGENT_STOP_PERMISSIONS[TENANT_STOP_ACTION]!);
      await stopLock(tx, tid, false);
      const now = clock();
      // A second stop keeps who stopped first and why, and sweeps again.
      await tx.query(`INSERT INTO agent_stops (tenant_id, revision, stopped, stopped_at, stopped_by, note) VALUES ($1,1,true,$2,$3,$4)
        ON CONFLICT (tenant_id) DO UPDATE SET revision=agent_stops.revision+1, stopped=true, stopped_at=$2, stopped_by=$3, note=$4,
          resumed_at=NULL, resumed_by=NULL WHERE NOT agent_stops.stopped`, [tid, now, binding.actorId, p.note ?? null]);
      const cancelled = await qRows<{ run: string | null }>(tx, `UPDATE agent_tasks SET status='cancelled', lease_token=NULL, lease_expires_at=NULL,
        finished_at=$2, updated_at=$2 WHERE tenant_id=$1 AND status IN ('queued','claimed') RETURNING input->>'runId' AS run`, [tid, now]);
      // G-29: a run ends with its task, so a worker that is still on it can write nothing more, even after a quick resume.
      for (const { run } of cancelled) {
        const open = run && await loadRun(tx, tid, run, true);
        if (open && open.status === "running") await closeRun(tx, tid, open.id, open.agent, now, "tenant_killed");
      }
      // Every agent-requested message without a final outcome, delivered to the worker or not yet.
      // `held_at` names the hold, so a new hold of the same message is always later than the one before.
      await tx.query(`INSERT INTO agent_send_holds (tenant_id, message_id, action_id, held_at)
        SELECT o.tenant_id, m.id, a.id, $2 FROM outbox o
          JOIN actions a ON a.tenant_id=o.tenant_id AND a.id=o.action_id
          CROSS JOIN LATERAL (SELECT CASE WHEN o.payload->>'messageId' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            THEN (o.payload->>'messageId')::uuid END AS id) m
          LEFT JOIN message_deliveries d ON d.tenant_id=o.tenant_id AND d.message_id=m.id
         WHERE o.tenant_id=$1 AND o.event_type=$3 AND m.id IS NOT NULL AND ((d.id IS NULL AND o.processed_at IS NULL) OR d.status IN ('pending','leased','uncertain'))
           AND (a.actor_id = ANY($4::uuid[]) OR ${agentReply("o.tenant_id", "m.id", "$4")})
        ON CONFLICT (tenant_id, message_id) DO UPDATE SET held_at=greatest($2, agent_send_holds.held_at + interval '1 ms'), decision=NULL, decided_at=NULL, decided_by=NULL
          WHERE agent_send_holds.decision='released'`, [tid, now, MESSAGE_SEND_REQUESTED, agentPrincipals(tid)]);
      return stopResult(tx, tid, cancelled.length);
    },
  },
  [TENANT_RESUME_ACTION]: {
    resolveTarget: resolveTenant,
    async handle({ tx, command, binding, clock }) {
      const { payload: p } = parseOrFail(resumeAgentsCommandSchema, command), tid = binding.tenantId;
      await requireMember(tx, tid, binding.actorId, AGENT_STOP_PERMISSIONS[TENANT_RESUME_ACTION]!);
      await stopLock(tx, tid, false);
      const row = await stopRow(tx, tid);
      if (!row || row.revision !== p.expectedRevision) throw staleRevision(row?.revision ?? 0);
      if (!row.stopped) throw new Conflict("The agents are not stopped", { reason: "not_stopped" });
      // Held sends stay held: each one needs its own release (G-28).
      await tx.query("UPDATE agent_stops SET revision=revision+1, stopped=false, resumed_at=$2, resumed_by=$3 WHERE tenant_id=$1",
        [tid, clock(), binding.actorId]);
      return stopResult(tx, tid, 0);
    },
  },
  [SEND_RELEASE_ACTION]: decideHandler(SEND_RELEASE_ACTION, "released"),
  [SEND_DISCARD_ACTION]: decideHandler(SEND_DISCARD_ACTION, "discarded"),
});
