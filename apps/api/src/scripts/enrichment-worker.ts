// Entry point: `pnpm enrichment:worker` (enrichment.md E-3, E-15).
import process from "node:process";
import { parseEnrichmentRunnerEnv } from "../enrichment/config.js";
import { startEnrichmentWorker } from "../enrichment/start.js";
import { runWorkerCli } from "./worker-cli.js";

await runWorkerCli("ENRICHMENT_WORKER", "Enrichment", parseEnrichmentRunnerEnv(process.env), (e, d) => {
  const { worker, pool } = startEnrichmentWorker(e, d);
  return {
    run: async () => ({
      claimed: (await worker.runOnce({ claimLimit: e.claimLimit })).claimed,
      purged: await worker.purgeExpired(),
    }),
    close: () => pool.end(),
  };
}, (s) => s.claimed > 0 || s.purged > 0);
