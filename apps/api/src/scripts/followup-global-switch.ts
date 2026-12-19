// Entry point: `pnpm followup:global-switch on|off ["note"]` (agents.md G-3).
import process from "node:process";
import { setGlobalAgentSwitch } from "@zs/core";
import { asService } from "@zs/db";
import { assertPinnedTls } from "../delivery/worker-kit.js";
import { requireCliPool } from "./cli-kit.js";

const [state, ...words] = process.argv.slice(2);
if (state !== "on" && state !== "off") { console.error('Usage: pnpm followup:global-switch on|off ["note"]'); process.exit(2); }
const url = process.env.FOLLOWUP_SERVICE_DATABASE_URL;
if (!url) throw new Error("FOLLOWUP_SERVICE_DATABASE_URL is required");
assertPinnedTls("FOLLOWUP_SERVICE_DATABASE_URL", url, process.env.DATABASE_CA_CERT);
const note = words.join(" ").trim();
if (note.length > 500) throw new Error("The note is at most 500 characters");

const pool = requireCliPool("FOLLOWUP_SERVICE_DATABASE_URL", "zs-followup-switch");
try {
  await asService(pool, (tx) => setGlobalAgentSwitch(tx, { killed: state === "off", note: note || null, now: new Date() }));
  console.log(state === "off" ? "Follow-up agent stopped for every tenant" : "Follow-up agent global switch is on");
} finally {
  await pool.end();
}
