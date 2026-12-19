// Throttled runner heartbeat writes (plans.md PL-26); never throws or delays a cron past its cap.
import type { PlanRunner } from "@zs/contracts";
import { asService, type Transaction } from "@zs/db";
import type { Pool } from "pg";
import { boundedService, type ServiceRun } from "./cron-alerts.js";
import { runFailure } from "./cron-outcome.js";

export interface RunnerBeat { readonly runner: PlanRunner; readonly freshForSeconds: number }
export interface RunnerHeartbeats { beat(beats: readonly RunnerBeat[]): Promise<void> }
export const HEARTBEAT_MIN_GAP_MS = 60_000, HEARTBEAT_CAP_MS = 2_000, DELIVERY_HEARTBEAT_SECONDS = 30 * 60;
export const followUpHeartbeatSeconds = (slotMinutes: number, intervalMs: number) =>
  Math.max(slotMinutes * 60 * 2, Math.ceil(intervalMs / 1000) * 2);

export function createRunnerHeartbeats(deps: {
  readonly service: ServiceRun; readonly clock: { now(): Date };
  readonly report?: (message: string, error: unknown) => void; readonly minGapMs?: number; readonly capMs?: number;
}): RunnerHeartbeats {
  const minGap = deps.minGapMs ?? HEARTBEAT_MIN_GAP_MS, cap = deps.capMs ?? HEARTBEAT_CAP_MS;
  const last = new Map<PlanRunner, number>();
  return {
    async beat(beats) {
      const now = deps.clock.now().getTime();
      const due = beats.filter((e) => now - (last.get(e.runner) ?? -Infinity) >= minGap);
      if (due.length === 0) return;
      const before = new Map(due.map((e) => [e.runner, last.get(e.runner)] as const));
      for (const e of due) last.set(e.runner, now);
      let timedOut = false;
      try {
        await boundedService(deps.service, cap, (tx: Transaction) => tx.query(
          `INSERT INTO runner_heartbeats (runner, beat_at, fresh_for_seconds)
           SELECT t.runner, clock_timestamp(), t.fresh FROM unnest($1::text[], $2::int[]) AS t(runner, fresh)
           ON CONFLICT (runner) DO UPDATE SET
             beat_at = GREATEST(runner_heartbeats.beat_at, EXCLUDED.beat_at), fresh_for_seconds = EXCLUDED.fresh_for_seconds`,
          [due.map((e) => e.runner), due.map((e) => e.freshForSeconds)],
        ), "heartbeat write timed out", () => { timedOut = true; });
      } catch (error) {
        if (!timedOut) for (const [r, prev] of before) if (prev === undefined) last.delete(r); else last.set(r, prev);
        try { (deps.report ?? ((m, p) => console.error(m, p)))("Runner heartbeat not recorded", error); } catch { /* last resort */ }
      }
    },
  };
}

export const withHeartbeats = <R extends { run(): Promise<object> }>(
  runner: R, input: { readonly job: "followup" | "delivery"; readonly heartbeats: RunnerHeartbeats; readonly beats: readonly RunnerBeat[] },
): R => ({
  ...runner,
  async run() {
    const summary = await runner.run();
    if (runFailure(input.job, summary) === null) await input.heartbeats.beat(input.beats);
    return summary;
  },
});
export const serviceOnPool = (pool: Pool): ServiceRun => (work) => asService(pool, work);
