// Entry point: `pnpm voice:number` (twilio.md T-10).
import process from "node:process";
import { assignVoiceNumber, defaultDisclosure } from "@zs/core";
import { asService } from "@zs/db";
import { parseVoiceNumberArgs, VOICE_NUMBER_USAGE } from "../voice-number.js";
import { requireCliPool } from "./cli-kit.js";

const args = parseVoiceNumberArgs(process.argv.slice(2));
if (!args) { console.error(VOICE_NUMBER_USAGE); process.exit(2); }
const pool = requireCliPool("DELIVERY_DATABASE_URL", "zs-voice-number");
try {
  const result = await asService(pool, async (tx) => {
    let disclosure: { version: string; text: string } | undefined;
    const version = args.disclosureVersion;
    if (version !== undefined && args.disclosureText !== undefined) disclosure = { version, text: args.disclosureText };
    else if (version !== undefined) {
      const recorded = await tx.query(
        "SELECT 1 FROM voice_textback_disclosures WHERE tenant_id=$1 AND version=$2", [args.tenantId, version],
      );
      if (!recorded.rowCount) {
        const q = await tx.query<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [args.tenantId]);
        const name = q.rows[0]?.name;
        if (name === undefined) throw new Error("Unknown tenant");
        disclosure = { version, text: defaultDisclosure(name) };
      }
    }
    return assignVoiceNumber(tx, {
      tenantId: args.tenantId, forwardTo: args.forwardTo,
      ...(args.ringSeconds === undefined ? {} : { ringSeconds: args.ringSeconds }),
      ...(args.textbackEnabled === undefined ? {} : { textbackEnabled: args.textbackEnabled }),
      ...(args.bookingUrl === undefined ? {} : { bookingUrl: args.bookingUrl }),
      ...(disclosure ? { disclosure } : version === undefined ? {} : { disclosureVersion: version }),
      now: new Date(),
    });
  });
  console.log(result === null
    ? `Removed the voice number of ${args.tenantId}`
    : `Tenant ${args.tenantId}: ${result.phoneNumber} rings ${result.forwardTo} `
      + `for ${result.ringSeconds}s; text-back ${result.textbackEnabled ? "on" : "off"}`);
} finally {
  await pool.end();
}
