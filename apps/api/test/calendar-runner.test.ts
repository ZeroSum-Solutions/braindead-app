// M5 calendar runner (google-calendar.md G-6..G-10): GET /cron/calendar and run loop.
import { beforeEach, describe, expect, it } from "vitest";
import { createCalendarRunner, type CalendarPassWorker, type CalendarRunSummary } from "../src/calendar/runner.js";
import { cronSuite } from "./api-test-kit.js";
const sum = (over: Partial<CalendarRunSummary> = {}): CalendarRunSummary => ({ passes: 1, counts: {}, budgetSpent: false, ...over });
describe("GET /cron/calendar & createCalendarRunner", () => {
  cronSuite({
    path: "/cron/calendar", killSwitch: "CALENDAR_WORKER", name: "Calendar",
    summary: sum({ passes: 2, counts: { synced: 3, pushed: 1 } }), wrongPaths: ["/cron/delivery", "/cron/billing", "/"],});
  const START = Date.parse("2026-10-20T09:00:00.000Z");
  let now = START;
  const clock = { now: () => new Date(now) };
  beforeEach(() => { now = START; });
  const stub = (passes: Array<{ counts: Record<string, unknown>; takesMs?: number }>) => {
    let calls = 0; const deadlines: number[] = [];
    const worker: CalendarPassWorker = {
      async runOnce({ deadline }) {
        deadlines.push(deadline.getTime()); const pass = passes[calls++]!; now += pass.takesMs ?? 0; return pass.counts;
      },};
    return { worker, calls: () => calls, deadlines };
  };
  const idle = { synced: 0, pushed: 0, notifications: 0 };

  it("sums active passes, ignores non-counts, stops on failure-only/budget, passes deadline (G-10)", async () => {
    for (const [passes, budgetMs, expected, expCalls] of [[[{ counts: idle }], 20_000, sum({ counts: idle }), 1],
      [[{ counts: { synced: 2, pushed: 1, notifications: 0 } }, { counts: { synced: 1, pushed: 0, notifications: 3 } }, { counts: idle }],
        20_000, { passes: 3, counts: { synced: 3, pushed: 1, notifications: 3 }, budgetSpent: false }, 3],
      [[{ counts: { synced: 1, label: "x", nested: { a: 1 }, bad: Number.NaN } }, { counts: { synced: 0, label: "y" } }],
        20_000, { passes: 2, counts: { synced: 1 }, budgetSpent: false }, 2],
      [[{ counts: { synced: 0, stepsFailed: 2 } }], 20_000, { passes: 1, counts: { synced: 0, stepsFailed: 2 }, budgetSpent: false }, 1],
      [[{ counts: { synced: 1 }, takesMs: 3_000 }, { counts: { synced: 1 }, takesMs: 2_000 }, { counts: { synced: 1 } }],
        5_000, { passes: 2, counts: { synced: 2 }, budgetSpent: true }, 2],
      [[{ counts: { synced: 1 }, takesMs: 9_000 }], 1_000, { passes: 1, counts: { synced: 1 }, budgetSpent: true }, 1],] as const) {
      now = START; const s = stub([...passes]);
      expect(await createCalendarRunner({ worker: s.worker, clock, budgetMs }).run()).toEqual(expected);
      expect(s.calls()).toBe(expCalls);
    }
    now = START;
    const s = stub([{ counts: { synced: 1 }, takesMs: 2_000 }, { counts: { synced: 1 }, takesMs: 1_000 }, { counts: idle }]);
    await createCalendarRunner({ worker: s.worker, clock, budgetMs: 5_000 }).run();
    expect(s.deadlines).toEqual([START + 5_000, START + 5_000, START + 5_000]);
    const boom: CalendarPassWorker = { runOnce: async () => { throw new Error("pool closed"); } };
    await expect(createCalendarRunner({ worker: boom, clock, budgetMs: 20_000 }).run()).rejects.toThrow("pool closed");
  });
});
