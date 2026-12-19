// Entry point: `pnpm calendar:worker` (google-calendar.md G-6).
import process from "node:process";
import { parseCalendarEnv } from "../calendar/config.js";
import { startCalendarRunner } from "../calendar/start.js";
import { runPoolRunner } from "./worker-cli.js";

await runPoolRunner(
  "CALENDAR_WORKER", "Calendar", parseCalendarEnv(process.env).runner, startCalendarRunner,
  (s) => Object.values(s.counts).some((c) => c > 0),
);
