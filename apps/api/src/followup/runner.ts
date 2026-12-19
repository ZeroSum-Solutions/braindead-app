// Scheduled follow-up runner (agents.md G-13, G-16, G-19, G-20).
import { TEMPLATED_KINDS, isTemplatedKind, type TemplatedKind } from "@zs/contracts";
import { dueFollowUpTenants, dueKindTenants, scheduleSlot, stalledRuns, type FollowUpAgent, type TemplatedAgents } from "@zs/core";
import type { Transaction } from "@zs/db";

export interface TemplatedKindSummary {
  readonly due: number; readonly finished: number; readonly queued: number;
  readonly skipped: number; readonly stopped: number; readonly errors: number;
}
export interface ScheduledFollowUpSummary {
  readonly slot: string; readonly globalKilled: boolean; readonly due: number;
  readonly finished: number; readonly drafted: number; readonly skipped: number;
  readonly stopped: number; readonly errors: number; readonly budgetSpent: boolean;
  readonly stalled: number; readonly templated?: Readonly<Partial<Record<TemplatedKind, TemplatedKindSummary>>>;
}
export interface ScheduledFollowUpReport { readonly tenantId: string; readonly slot: string; readonly error: unknown }
export const DEFAULT_TEMPLATED_PER_TENANT_MS = 2_000;

export function createScheduledFollowUps(input: {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly agent: Pick<FollowUpAgent, "runScheduled" | "stallRun">;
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
      let stalled = 0, stallErrors = 0, budgetSpent = false;
      const runBatch = async (
        ids: readonly string[], allowanceMs: number,
        exec: (id: string) => Promise<{ status: string; drafted: number; skipped: number; stopReason: unknown }>,
      ) => {
        const c = { finished: 0, drafted: 0, skipped: 0, stopped: 0, errors: 0 };
        for (const tenantId of ids) {
          if (clock.now().getTime() - started + allowanceMs > budgetMs) { budgetSpent = true; break; }
          try {
            const run = await exec(tenantId);
            if (run.status === "running") continue;
            c.finished += 1; c.drafted += run.drafted; c.skipped += run.skipped;
            if (run.stopReason) c.stopped += 1;
          } catch (error) { c.errors += 1; input.report?.({ tenantId, slot, error }); }
        }
        return c;
      };
      // G-16: close stalled runs first so late steps are refused.
      for (const s of await service((tx) => stalledRuns(tx, startedAt, stallAfterMs))) {
        try {
          if (s.agentKind === "inquiry_followup") await agent.stallRun(s.tenantId, s.runId);
          else if (templated && isTemplatedKind(s.agentKind)) await templated.stallRun(s.agentKind, s.tenantId, s.runId);
          else continue;
          stalled += 1;
        } catch (error) { stallErrors += 1; input.report?.({ tenantId: s.tenantId, slot, error }); }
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
        slot, globalKilled: due.globalKilled, due: due.tenantIds.length, ...main,
        errors: main.errors + stallErrors, budgetSpent, stalled, templated: byKind,
      };
    },
  };
}
export type ScheduledFollowUps = ReturnType<typeof createScheduledFollowUps>;
