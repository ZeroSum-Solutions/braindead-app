// M5 calendar worker runner (google-calendar.md G-6..G-10).
import { createCalendarWorker, type CalendarWorkerConfig, type CalendarWorkerReport, type GoogleClient } from "@zs/core";
import type { Pool } from "pg";
import { serviceOf } from "../delivery/worker-kit.js";

export interface CalendarPassWorker { runOnce(options: { readonly deadline: Date }): Promise<object> }
export interface CalendarRunSummary { readonly passes: number; readonly counts: Record<string, number>; readonly budgetSpent: boolean }

export const createCalendarWorkerFromPool = (deps: {
  readonly pool: Pool; readonly google: GoogleClient; readonly clock: { now(): Date };
  readonly generateId: () => string; readonly config: CalendarWorkerConfig;
  readonly report?: (event: CalendarWorkerReport) => void;
}): CalendarPassWorker => createCalendarWorker({
  service: serviceOf(deps.pool), google: deps.google, clock: deps.clock,
  generateId: deps.generateId, config: deps.config, ...(deps.report ? { report: deps.report } : {}),
});

const numericCounts = (pass: object): Array<[string, number]> =>
  Object.entries(pass).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));

export function createCalendarRunner(input: {
  readonly worker: CalendarPassWorker; readonly clock: { now(): Date }; readonly budgetMs: number;
}) {
  const { worker, clock, budgetMs } = input;
  return {
    async run(): Promise<CalendarRunSummary> {
      const started = clock.now().getTime(), deadline = new Date(started + budgetMs);
      const counts: Record<string, number> = {};
      let passes = 0, budgetSpent = false;
      for (;;) {
        if (passes > 0 && clock.now().getTime() - started >= budgetMs) { budgetSpent = true; break; }
        const pass = numericCounts(await worker.runOnce({ deadline }));
        passes += 1;
        for (const [name, count] of pass) counts[name] = (counts[name] ?? 0) + count;
        // Swallowed failures (stepsFailed) are not movement; looping on them would burn the budget.
        if (pass.every(([name, count]) => count === 0 || name === "stepsFailed")) break;
      }
      return { passes, counts, budgetSpent };
    },
  };
}
export type CalendarRunner = ReturnType<typeof createCalendarRunner>;
