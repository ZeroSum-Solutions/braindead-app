// Entry point: `pnpm sms:number` (twilio.md T-7).
import process from "node:process";
import { assignSmsNumber } from "@zs/core";
import { asService } from "@zs/db";
import { parseSmsNumberArgs, SMS_NUMBER_USAGE } from "../sms-number.js";
import { requireCliPool } from "./cli-kit.js";

const args = parseSmsNumberArgs(process.argv.slice(2));
if (!args) { console.error(SMS_NUMBER_USAGE); process.exit(2); }
const pool = requireCliPool("DELIVERY_DATABASE_URL", "zs-sms-number");
try {
  const result = await asService(pool, (tx) => assignSmsNumber(tx, {
    tenantId: args.tenantId, phoneNumber: args.phoneNumber,
    ...(args.helpReply === undefined ? {} : { helpReply: args.helpReply }), now: new Date(),
  }));
  console.log(
    result.phoneNumber === null
      ? `Removed the SMS number of ${args.tenantId}`
      : `Tenant ${args.tenantId} sends SMS from ${result.phoneNumber}`,
  );
} finally {
  await pool.end();
}
