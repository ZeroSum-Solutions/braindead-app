// M6 run and decision records (agents.md G-10, G-11).
import type {
  AgentKind, FollowUpDecision, FollowUpRun, FollowUpRunDetail, FollowUpRunPage,
  FollowUpSkipReason, FollowUpStopReason, ListFollowUpRunsQuery,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { decodeCursor, encodeCursor, microsToTimestamp, timestampToMicros } from "../reads/cursor.js";
import { page } from "../reads/page.js";
import { iso, qOne, qRows } from "./shared.js";

interface RunRow {
  agent: FollowUpRun["agent"]; id: string; requested_by: string | null; started_at: Date; finished_at: Date | null;
  status: FollowUpRun["status"]; stop_reason: FollowUpStopReason | null; considered: number; drafted: number; skipped: number;
}
interface DecisionRow {
  id: string; run_id: string; intake_item_id: string; contact_id: string; outcome: "drafted" | "skipped";
  reason: FollowUpSkipReason | null; reply_id: string | null; approval_id: string | null; created_at: Date;
}
const RUN_COLS = "id, agent, requested_by, started_at, finished_at, status, stop_reason, considered, drafted, skipped";
const DEC_COLS = "id, run_id, intake_item_id, contact_id, outcome, reason, reply_id, approval_id, created_at";
const runRecord = (r: RunRow): FollowUpRun => ({
  id: r.id, agent: r.agent, requestedBy: r.requested_by, startedAt: r.started_at.toISOString(), finishedAt: iso(r.finished_at),
  status: r.status, stopReason: r.stop_reason, considered: r.considered, drafted: r.drafted, skipped: r.skipped,
});
export const decisionRecord = (r: DecisionRow): FollowUpDecision => ({
  id: r.id, runId: r.run_id, intakeItemId: r.intake_item_id, contactId: r.contact_id, outcome: r.outcome,
  reason: r.reason, replyId: r.reply_id, approvalId: r.approval_id, createdAt: r.created_at.toISOString(),
});
export const loadRun = async (tx: Transaction, tid: string, runId: string, lock = false) => {
  const r = await qOne<RunRow>(tx, `SELECT ${RUN_COLS} FROM agent_runs WHERE tenant_id=$1 AND id=$2${lock ? " FOR UPDATE" : ""}`, [tid, runId]);
  return r ? runRecord(r) : null;
};
export const loadDecision = async (tx: Transaction, tid: string, id: string) => {
  const r = await qOne<DecisionRow>(tx, `SELECT ${DEC_COLS} FROM agent_followups WHERE tenant_id=$1 AND id=$2`, [tid, id]);
  return r ? decisionRecord(r) : null;
};
export async function loadRunWithDecisions<R extends object, D>(
  tx: Transaction, tid: string, runId: string, kind: AgentKind, table: string, cols: string, map: (r: R) => D,
): Promise<(FollowUpRun & { decisions: D[] }) | null> {
  const run = await loadRun(tx, tid, runId);
  if (!run || run.agent !== kind) return null;
  const rows = await qRows<R>(tx, `SELECT ${cols} FROM ${table} WHERE tenant_id=$1 AND run_id=$2 ORDER BY created_at, id`, [tid, runId]);
  return { ...run, decisions: rows.map(map) };
}
export const getRun = (tx: Transaction, tid: string, runId: string): Promise<FollowUpRunDetail | null> =>
  loadRunWithDecisions(tx, tid, runId, "inquiry_followup", "agent_followups", DEC_COLS, decisionRecord);
export async function listRuns(tx: Transaction, tid: string, q: ListFollowUpRunsQuery): Promise<FollowUpRunPage> {
  const after = decodeCursor("agents.runs", q);
  const rows = await qRows<RunRow & { position: string }>(tx,
    `SELECT ${RUN_COLS}, ${timestampToMicros("started_at")} AS position FROM agent_runs
      WHERE tenant_id=$1 AND agent='inquiry_followup' ${after ? `AND (started_at, id) < (${microsToTimestamp("$4")}, $5::uuid)` : ""}
      ORDER BY started_at DESC, id DESC LIMIT $2 OFFSET $3`,
    after ? [tid, q.limit + 1, 0, after[0], after[1]] : [tid, q.limit + 1, q.offset]);
  return page(rows.map(runRecord), q, (i) => encodeCursor("agents.runs", [rows[i]!.position, rows[i]!.id]));
}
