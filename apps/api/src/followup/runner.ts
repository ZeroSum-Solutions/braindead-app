// Scheduled follow-up runner (agents.md G-13, G-16, G-19, G-20, G-29).
import { TEMPLATED_KINDS, isTemplatedKind, type TemplatedKind } from "@zs/contracts";
import {
  dueFollowUpTenants, dueKindTenants, openTaskSteps, scheduleSlot, stalledRuns, type FollowUpAgent, type TemplatedAgents,
} from "@zs/core";
import type { Transaction } from "@zs/db";

interface TemplatedKindSummary {
  readonly due: number; readonly finished: number; readonly queued: number;
  readonly skipped: number; readonly stopped: number; readonly errors: number;
}
interface ScheduledFollowUpSummary {
  readonly slot: string; readonly globalKilled: boolean; readonly due: number;
  readonly finished: number; readonly drafted: number; readonly skipped: number;
  readonly stopped: number; readonly errors: number; readonly budgetSpent: boolean;
  /** Runs a dead worker or an error left, worked again here (G-29). */
  readonly resumed: number;
  readonly stalled: number; readonly templated?: Readonly<Partial<Record<TemplatedKind, TemplatedKindSummary>>>;
}
export interface ScheduledFollowUpReport { readonly tenantId: string; readonly slot: string; readonly error: unknown }
export const DEFAULT_TEMPLATED_PER_TENANT_MS = 2_000;

export function createScheduledFollowUps(input: {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly agent: Pick<FollowUpAgent, "runScheduled" | "stallRun" | "takeStep">;
  readonly templated?: Pick<TemplatedAgents, "runScheduled" | "stallRun">;
  readonly clock: { now(): Date }; readonly slotMinutes: number; readonly budgetMs: number;
  readonly stallAfterMs: number; readonly perTenantMs: number; readonly templatedPerTenantMs?: number;
  readonly report?: (event: ScheduledFollowUpReport) => void;
}) {
  const { service, agent, templated, clock, slotMinutes, budgetMs, perTenantMs, stallAfterMs } = input;
  const tplMs = input.templatedPerTenantMs ?? DEFAULT_TEMPLATED_PER_TENANT_MS;
  return {
    async run(): Promise<ScheduledFollowUpSummary> {
      const startedAt = clock.now(), started = startedAt.getTime(), slot = scheduleSlot(startedAt, slotMinutes);
      let stalled = 0, resumed = 0, sweepErrors = 0, budgetSpent = false;
      const spent = (allowanceMs: number) => {
        const over = clock.now().getTime() - started + allowanceMs > budgetMs;
        budgetSpent ||= over; return over;
      };
      interface Counts { drafted: number; skipped: number; stopped: number }
      const old: Counts = { drafted: 0, skipped: 0, stopped: 0 };
      const count = (c: Counts, run: { drafted: number; skipped: number; stopReason: unknown }) => {
        c.drafted += run.drafted; c.skipped += run.skipped;
        if (run.stopReason) c.stopped += 1;
      };
      const runBatch = async (
        ids: readonly string[], allowanceMs: number,
        exec: (id: string) => Promise<{ status: string; drafted: number; skipped: number; stopReason: unknown }>,
      ) => {
        const c = { finished: 0, drafted: 0, skipped: 0, stopped: 0, errors: 0 };
        for (const tenantId of ids) {
          if (spent(allowanceMs)) break;
          try {
            const run = await exec(tenantId);
            if (run.status === "running") continue;
            c.finished += 1; count(c, run);
          } catch (error) { c.errors += 1; input.report?.({ tenantId, slot, error }); }
        }
        return c;
      };
      // G-29: first the runs whose worker died or failed, while they are open.
      for (const s of await service((tx) => openTaskSteps(tx, startedAt, { types: ["inquiry_followup_run"] }))) {
        if (spent(perTenantMs)) break;
        try {
          const run = await agent.takeStep(s);
          if (run) { resumed += 1; count(old, run); }
        } catch (error) { sweepErrors += 1; input.report?.({ tenantId: s.tenantId, slot, error }); }
      }
      // G-16: close what is left stalled, so late steps are refused.
      for (const s of await service((tx) => stalledRuns(tx, startedAt, stallAfterMs))) {
        try {
          if (s.agentKind === "inquiry_followup") { if (!(await agent.stallRun(s.tenantId, s.runId))) continue; }
          else if (templated && isTemplatedKind(s.agentKind)) await templated.stallRun(s.agentKind, s.tenantId, s.runId);
          else continue;
          stalled += 1;
        } catch (error) { sweepErrors += 1; input.report?.({ tenantId: s.tenantId, slot, error }); }
      }
      const due = await service((tx) => dueFollowUpTenants(tx, startedAt, slot));
      const main = await runBatch(due.tenantIds, perTenantMs, (id) => agent.runScheduled(id, slot));
      const byKind: Partial<Record<TemplatedKind, TemplatedKindSummary>> = {};
      for (const kind of templated ? TEMPLATED_KINDS : []) {
        const kd = await service((tx) => dueKindTenants(tx, kind, startedAt, slot));
        const { drafted: queued, ...rest } = await runBatch(kd.tenantIds, tplMs, (id) => templated!.runScheduled(kind, id, slot));
        byKind[kind] = { due: kd.tenantIds.length, queued, ...rest };
      }
      return {
        slot, globalKilled: due.globalKilled, due: due.tenantIds.length, finished: main.finished,
        drafted: main.drafted + old.drafted, skipped: main.skipped + old.skipped, stopped: main.stopped + old.stopped,
        errors: main.errors + sweepErrors, budgetSpent, resumed, stalled, templated: byKind,
      };
    },
  };
}
export type ScheduledFollowUps = ReturnType<typeof createScheduledFollowUps>;
