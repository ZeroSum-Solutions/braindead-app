// Bounded document intake PDF sweep runner (document-intake.md DL-16).
export interface IntakeSweepSummary {
  readonly removed: number;
  readonly batch: number;
  readonly stopped: "empty" | "batch" | "budget";
}
export interface IntakeSweepRunner {
  run(): Promise<IntakeSweepSummary>;
}

export const SWEEP_CHUNK = 1;

export const createIntakeSweepRunner = (deps: {
  readonly sweep: { sweepFiles(limit: number): Promise<number> };
  readonly batch: number;
  readonly budgetMs: number;
  readonly now: () => number;
}): IntakeSweepRunner => ({
  async run() {
    const started = deps.now();
    let removed = 0;
    for (;;) {
      if (removed >= deps.batch) return { removed, batch: deps.batch, stopped: "batch" };
      if (deps.now() - started >= deps.budgetMs) return { removed, batch: deps.batch, stopped: "budget" };
      const ask = Math.min(SWEEP_CHUNK, deps.batch - removed);
      const done = await deps.sweep.sweepFiles(ask);
      removed += done;
      if (done < ask) return { removed, batch: deps.batch, stopped: "empty" };
    }
  },
});
