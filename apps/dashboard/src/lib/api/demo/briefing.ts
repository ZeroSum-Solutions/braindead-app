/** Demo briefing on Home (inbox-home.md H-9..H-12). The demo always holds data, so it has no setup step. */
import * as C from "@zs/contracts";
import { addDays, startOfZonedDay, zonedDateKey } from "../../time";
import type { WriteOptions } from "../types";
import { DEMO_AGENT_ACTOR_ID, type DemoBooking } from "./seed";
import * as S from "./shared";

interface BriefingCtx extends S.DemoCtx {
  bookings: ReadonlyMap<string, DemoBooking>; contacts: ReadonlyMap<string, C.ContactRecord>;
  replies: ReadonlyMap<string, C.ReplyRecord>; threads(): C.ThreadSummary[]; approvalCount(): Promise<C.ApprovalSummary>;
}

export function createDemoBriefing(ctx: BriefingCtx) {
  const opened = new Map<string, { openedAt: number; since: number }>();
  const windowAt = (at: number) => {
    const last = opened.get(ctx.actor().userId);
    return last && at < last.openedAt + C.BRIEFING_CURRENT_MS ? { opened: true, since: last.since }
      : { opened: false, since: last?.openedAt ?? at - C.FIRST_BRIEFING_MS };
  };
  return {
    async getBriefing(zone: string): Promise<C.HomeBriefing> {
      await ctx.wait();
      const query = ctx.parse(C.briefingQuerySchema, { zone }), now = ctx.now().getTime(), window = windowAt(now);
      const today = zonedDateKey(now, query.zone), since = S.isoAt(window.since);
      const [from, to] = [today, addDays(today, 1)].map((key) => startOfZonedDay(key, query.zone).toISOString()) as [string, string];
      const count = <T>(rows: Iterable<T>, keep: (row: T) => boolean) => [...rows].filter(keep).length;
      const counts: Partial<Record<C.BriefingLineKind, number>> = {
        approvals: ctx.actor().role === "owner" ? (await ctx.approvalCount()).pending : 0,
        threads: count(ctx.threads(), (t) => t.needsReply || t.needsReview),
        bookings_today: count(ctx.bookings.values(), (b) => b.status === "confirmed" && b.startsAt >= from && b.startsAt < to),
        new_leads: count(ctx.contacts.values(), (c) => c.createdAt > since),
        reply_drafts: count(ctx.replies.values(), (r) => r.draftedBy.userId === DEMO_AGENT_ACTOR_ID && r.createdAt > since),
      };
      return {
        asOf: S.isoAt(now), zone: query.zone, since, opened: window.opened, setup: null,
        lines: C.BRIEFING_LINE_KINDS.flatMap((kind) => (counts[kind] ? [C.briefingLine(kind, counts[kind])] : [])),
      };
    },
    openBriefing: (input: { asOf: string }, opts: WriteOptions) => ctx.idempotent(C.BRIEFING_OPEN_ACTION, input, opts, () => {
      const at = Date.parse(ctx.parse(C.openBriefingRequestSchema, input).asOf), window = windowAt(at), { userId } = ctx.actor();
      if (!window.opened) opened.set(userId, { openedAt: at, since: window.since });
      const row = opened.get(userId)!;
      return { openedAt: S.isoAt(row.openedAt), since: S.isoAt(row.since) };
    }),
  };
}
