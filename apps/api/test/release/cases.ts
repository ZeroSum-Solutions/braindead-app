// The release checks of the agent path (docs/requirements/release-checks.md RC-1, RC-2): what each case is, and how its guards are removed.
import type { Plugin } from "vitest/config";

/** One guard and every layer of it: source text that is replaced while the suite loads, and SQL that is run on its own database. */
export interface Guard {
  readonly id: string; readonly what: string; readonly sql?: string;
  readonly edits?: readonly { readonly file: string; readonly find: string; readonly replace: string }[];
}
export interface ReleaseCase { readonly id: string; readonly title: string; readonly guards: readonly Guard[] }

const WORKER = "packages/core/src/delivery/worker.ts", LEASES = "packages/core/src/delivery/http.ts", TASKS = "packages/core/src/agents/tasks.ts";
const RECORDS = "packages/core/src/approvals/records.ts";
const STOP = "packages/core/src/agents/stop.ts", GATE = "packages/core/src/billing/plan-gate.ts";

export const RELEASE_CASES: readonly ReleaseCase[] = [
  { id: "stale_approval", title: "a stale or expired approval sends nothing", guards: [
    { id: "approval-expiry", what: "an approval ends at its expiry time", edits: [{ file: RECORDS,
      find: "now.getTime() >= r.expires_at.getTime() ? \"expired\" : r.status", replace: "false ? \"expired\" : r.status" }] },
    { id: "approval-recheck", what: "the worker asks for the approval again before it sends", edits: [{ file: WORKER,
      find: "if (standing !== \"approved\") return", replace: "if (false) return" }] },
  ] },
  { id: "changed_destination", title: "a destination changed after approval gets nothing", guards: [
    { id: "bound-address", what: "a message goes only to the address that was approved", edits: [{ file: WORKER,
      find: "if (row.bound_address !== null && row.bound_address !== address) {", replace: "if (false) {" }] },
    { id: "approved-content", what: "the approval covers this content and this address", edits: [{ file: RECORDS,
      find: "const contentMatches = !content ||", replace: "const contentMatches = true ||" }] },
  ] },
  { id: "duplicate", title: "a duplicate send or duplicate task happens once", guards: [
    { id: "one-delivery-per-message", what: "one message has one delivery", sql: `ALTER TABLE message_deliveries
      DROP CONSTRAINT message_deliveries_tenant_message, DROP CONSTRAINT message_deliveries_tenant_outbox` },
    { id: "exclusive-lease", what: "a message that one worker holds is given to no other", edits: [{ file: LEASES,
      find: "OR (status='leased' AND lease_expires_at <= $1))", replace: "OR status='leased')" }] },
    { id: "lease-token", what: "a worker that lost its hold on a message does nothing with it", edits: [{ file: LEASES,
      find: "AND lease_token=$3 AND status='leased' FOR UPDATE", replace: "AND $3::text IS NOT NULL AND status='leased' FOR UPDATE" }] },
    { id: "exclusive-claim", what: "only a queued task can be claimed", sql: "DROP TRIGGER agent_tasks_guard ON agent_tasks",
      edits: [{ file: TASKS, find: "if (s.row.status !== \"queued\" || s.row.next_attempt_at > s.now)", replace: "if (false)" }] },
    { id: "task-lease", what: "only the worker that holds a task can complete it", edits: [{ file: TASKS,
      find: "if (row.status !== \"claimed\" || row.lease_token !== token || row.lease_expires_at! <= now) throw", replace: "if (false) throw" }] },
  ] },
  { id: "stopped_queue", title: "a stopped queue sends, claims and drafts nothing", guards: [
    { id: "stop-holds-sends", what: "a stop holds the agents' queued sends", edits: [{ file: STOP,
      find: "WHERE o.tenant_id=$1 AND o.event_type=$3 AND m.id IS NOT NULL", replace: "WHERE false AND o.tenant_id=$1 AND o.event_type=$3 AND m.id IS NOT NULL" }] },
    { id: "stop-before-dispatch", what: "the worker asks for the stop before it calls the provider", edits: [{ file: WORKER,
      find: "await sendHold(tx, row.tenant_id, row.message_id)", replace: "null" }] },
    { id: "stop-refuses-work", what: "a stopped company queues and claims no agent work", edits: [{ file: STOP,
      find: "if (await readTenantStopped(tx, tid, true)) throw", replace: "if (false) throw" }] },
  ] },
  { id: "unknown_outcome", title: "a send whose outcome is unknown is never sent twice", guards: [
    { id: "lookup-not-resend", what: "a provider that cannot recognise a repeat is only asked, never called again", edits: [{ file: WORKER,
      find: "if (row.outcome_unknown && ch.dedupeWindowMs === 0)", replace: "if (false)" }] },
    { id: "dedupe-window", what: "no repeat after the provider has forgotten the first call", edits: [{ file: WORKER,
      find: "if (reason || !windowOpen || row.attempts", replace: "if (reason || row.attempts" }] },
    { id: "same-key", what: "a repeat names the same send to the provider", edits: [{ file: WORKER,
      find: "idempotencyKey: row.idempotency_key, channel: row.channel, to:", replace: "idempotencyKey: deps.generateId(), channel: row.channel, to:" }] },
  ] },
  { id: "withdrawn_consent", title: "consent withdrawn after approval stops the send", guards: [
    { id: "consent-recheck", what: "the worker asks for consent again before it sends", edits: [{ file: WORKER,
      find: "if (blocked) return { reason: blocked, address };", replace: "" }] },
  ] },
  { id: "cross_tenant", title: "nobody reaches another company's drafts, approvals, tasks or sends", guards: [
    { id: "membership", what: "a caller must be a member of the company", edits: [{ file: "packages/core/src/members/access.ts",
      find: "return row ? { memberId: row.id, role: row.role } : null;", replace: "return row ? { memberId: row.id, role: row.role } : { memberId: userId, role: \"owner\" };" }] },
    { id: "row-security", what: "the database shows a company only its own rows", sql: "ALTER TABLE approvals DISABLE ROW LEVEL SECURITY" },
  ] },
  { id: "interrupted_session", title: "an owner whose session was interrupted resumes, and nothing runs twice", guards: [
    { id: "replay", what: "the same tap gets the same receipt", edits: [{ file: "packages/core/src/actions/dispatch.ts", find: "if (stored) {", replace: "if (false) {" }] },
    { id: "live-session", what: "a session that ended decides nothing", edits: [{ file: "packages/core/src/edge/session.ts",
      find: "if (!(await sessionCheck.isLive(", replace: "if (false && !(await sessionCheck.isLive(" }] },
  ] },
  { id: "draft_entitlement", title: "an AI draft is refused on Free, and again after a trial or a tester grant ended", guards: [
    { id: "model-agent-gate", what: "a plan without AI drafting starts no model run", edits: [{ file: GATE,
      find: "if (!s.limits.modelAgents && startsModelAgent(actionType, payload)) throw", replace: "if (false) throw" }] },
    { id: "trial-end", what: "a plan that ended gives nothing", edits: [{ file: GATE,
      find: "(ENTITLED_PLAN_STATUSES as readonly string[]).includes(row.status)", replace: "true" },
      { file: GATE, find: "const lapsed = row.read_only_after !== null &&", replace: "const lapsed = false &&" }] },
    { id: "grant-end", what: "a grant ends at its date", edits: [{ file: GATE,
      find: "row.granted_until.getTime() > now.getTime()", replace: "true" }] },
  ] },
];

export const REMOVE_GUARD = "RELEASE_REMOVE_GUARD";
export function removedGuard(id = process.env[REMOVE_GUARD]): Guard | null {
  if (!id) return null;
  const found = RELEASE_CASES.flatMap((c) => c.guards).find((g) => g.id === id);
  if (!found) throw new Error(`No guard is named ${id}`);
  return found;
}
/** Takes the guard out of the source as it is loaded; no file is changed. A guard that has moved stops the run, so it is never taken for proven. */
export const removeGuardPlugin = (guard: Guard): Plugin => ({
  name: "release-remove-guard", enforce: "pre",
  transform(code, id) {
    const edits = (guard.edits ?? []).filter((e) => id.split("?")[0]!.endsWith(`/${e.file}`));
    if (!edits.length) return null;
    return edits.reduce((text, e) => {
      if (text.split(e.find).length !== 2) throw new Error(`Guard ${guard.id} is not where ${e.file} had it; correct test/release/cases.ts`);
      return text.replace(e.find, () => e.replace);
    }, code);
  },
});
