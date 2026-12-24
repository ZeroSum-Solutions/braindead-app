// Entry point: `pnpm followup:worker` (agents.md G-13).
import process from "node:process";
import { parseFollowUpEnv } from "../followup/config.js";
import { startFollowUpRunner } from "../followup/start.js";
import { runWorkerCli } from "./worker-cli.js";

await runWorkerCli(
  "FOLLOWUP_AGENT", "Follow-up", parseFollowUpEnv(process.env).runner,
  async (e, d) => { const { runner, close } = await startFollowUpRunner(e, d); return { run: () => runner.run(), close }; },
  (s) => s.finished > 0 || s.resumed > 0 || s.errors > 0 || s.budgetSpent,
);
