// The briefing on Home (inbox-home.md H-9..H-12). Reads only: no model writes or shortens it.
import {
  BRIEFING_CURRENT_MS, BRIEFING_LINE_KINDS, BRIEFING_OPEN_ACTION, BRIEFING_SETUP_STEPS, BRIEFING_TARGET, FIRST_BRIEFING_MS,
  SEAT_CATALOG, briefingLine, openBriefingCommandSchema, roleCan,
  type BriefingLineKind, type BriefingSetupStep, type HomeBriefing, type Seat,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { agentActorId, seatActorId } from "../agents/principals.js";
import { resolveSettings } from "../agents/shared.js";
import { countPendingApprovals } from "../approvals/reads.js";
import { qFirst, qHit } from "../common.js";
import { parseOrFail } from "../crm/rows.js";
import { requireMember, type MemberAccess } from "../members/access.js";
import { countWaitingThreads } from "../reads/inbox.js";
import { loadSetup } from "../setup/handlers.js";
import { dayRange } from "./week.js";

interface BriefingRow { opened_at: Date; covers_from: Date }
const briefingRow = (tx: Transaction, tid: string, memberId: string) => qFirst<BriefingRow>(tx,
  "SELECT opened_at, covers_from FROM home_briefings WHERE tenant_id=$1 AND member_id=$2", [tid, memberId]);
const firstSince = (at: Date) => new Date(at.getTime() - FIRST_BRIEFING_MS);
/** H-10: the member's current briefing, or the next one, which starts where the last one was opened. */
const windowOf = (row: BriefingRow | undefined, at: Date): { opened: boolean; since: Date } =>
  row && at.getTime() < row.opened_at.getTime() + BRIEFING_CURRENT_MS ? { opened: true, since: row.covers_from }
    : { opened: false, since: row?.opened_at ?? firstSince(at) };

const count = async (tx: Transaction, from: string, params: readonly unknown[]) =>
  (await qFirst<{ n: number }>(tx, `SELECT count(*)::int AS n FROM ${from}`, params))!.n;
/** The seat itself and the agent kinds that sit in it (agents.md G-23). */
const seatPrincipals = (tid: string, seat: Seat) => [seatActorId(tid, seat), ...SEAT_CATALOG[seat].agentKinds.map((k) => agentActorId(tid, k))];
const queued = (tx: Transaction, tid: string, kind: string, since: Date) => count(tx,
  "agent_decisions WHERE tenant_id=$1 AND agent_kind=$2 AND outcome='queued' AND created_at>$3", [tid, kind, since]);

async function nextSetupStep(tx: Transaction, tid: string): Promise<BriefingSetupStep | null> {
  if (await qHit(tx, `SELECT 1 WHERE EXISTS (SELECT 1 FROM crm_contacts WHERE tenant_id=$1)
    OR EXISTS (SELECT 1 FROM bookings WHERE tenant_id=$1) OR EXISTS (SELECT 1 FROM intake_items WHERE tenant_id=$1)`, [tid])) return null;
  const stored = await loadSetup(tx, tid);
  return !stored ? "choose_template" : stored.setup.published ? "share_booking_page" : "publish_booking_page";
}

export async function homeBriefing(
  tx: Transaction, tid: string, member: MemberAccess, zone: string, now: Date,
): Promise<HomeBriefing> {
  const { opened, since } = windowOf(await briefingRow(tx, tid, member.memberId), now), today = dayRange(now.getTime(), zone);
  const reads: Readonly<Record<BriefingLineKind, () => Promise<number>>> = {
    approvals: async () => roleCan(member.role, "approve") ? (await countPendingApprovals(tx, tid, now, null)).pending : 0,
    threads: () => countWaitingThreads(tx, tid),
    bookings_today: () => count(tx, "bookings WHERE tenant_id=$1 AND status='confirmed' AND starts_at>=$2 AND starts_at<$3",
      [tid, new Date(today.from), new Date(today.to)]),
    new_leads: () => count(tx, "crm_contacts WHERE tenant_id=$1 AND created_at>$2", [tid, since]),
    reply_drafts: () => count(tx, "inbox_replies WHERE tenant_id=$1 AND drafted_by=ANY($2::uuid[]) AND created_at>$3",
      [tid, seatPrincipals(tid, "assistant"), since]),
    reminders: () => queued(tx, tid, "appointment_reminder", since),
    review_requests: () => queued(tx, tid, "review_request", since),
  };
  let lines: HomeBriefing["lines"] = [];
  for (const kind of BRIEFING_LINE_KINDS) {
    const n = await reads[kind]();
    if (n > 0) lines = [...lines, briefingLine(kind, n)];
  }
  const step = lines.length === 0 && roleCan(member.role, "business") ? await nextSetupStep(tx, tid) : null;
  return {
    asOf: now.toISOString(), zone, since: since.toISOString(), opened, lines,
    setup: step && { step, text: BRIEFING_SETUP_STEPS[step], target: "setup" },
  };
}

export const briefingHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [BRIEFING_OPEN_ACTION]: {
    resolveTarget: (tx, target) => resolveSettings(tx, target, BRIEFING_TARGET),
    async handle({ tx, command, binding, clock }) {
      const { payload } = parseOrFail(openBriefingCommandSchema, command), tid = binding.tenantId;
      const { memberId } = await requireMember(tx, tid, binding.actorId, "inbox.drafts");
      // From the instant the screen's figures were read, so nothing that came in after them falls between two briefings.
      const at = new Date(Math.min(Date.parse(payload.asOf), clock().getTime()));
      await tx.query(`INSERT INTO home_briefings (tenant_id, member_id, opened_at, covers_from) VALUES ($1,$2,$3,$4)
        ON CONFLICT (tenant_id, member_id) DO UPDATE SET covers_from=home_briefings.opened_at, opened_at=excluded.opened_at
          WHERE excluded.opened_at >= home_briefings.opened_at + $5 * interval '1 millisecond'`,
      [tid, memberId, at, firstSince(at), BRIEFING_CURRENT_MS]);
      const row = (await briefingRow(tx, tid, memberId))!;
      return { result: { openedAt: row.opened_at.toISOString(), since: row.covers_from.toISOString() } };
    },
  },
});
