// Entry point (local): seed Halden & Rowe demo tenant and print a dev JWT.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { Pool } from "pg";
import { bookingPageSnippets, signBookingKey } from "@zs/core";
import { migrate } from "@zs/db";
import { installAuthStub, startAuthSession, upsertAuthUser } from "@zs/db/local-auth";
import { assertLocalDatabaseUrl, jwtSecretSchema } from "../config.js";
import { signDevToken } from "../dev-token.js";
import { seedDemo } from "../seed/demo.js";
import { formatSeedReport, runtimeTargetFor } from "../seed/report.js";
import { ensureRuntimeLogin } from "../seed/runtime-login.js";
import { sysClock } from "./cli-kit.js";

const adminTarget = assertLocalDatabaseUrl(process.env.DATABASE_URL ?? "");
const secret = jwtSecretSchema.safeParse(process.env.JWT_SECRET ?? "");
if (!secret.success) throw new Error(`Set JWT_SECRET to the value the API uses: ${secret.error.issues[0]?.message}`);
const runtimeTarget = runtimeTargetFor(adminTarget, process.env.RUNTIME_DATABASE_URL);
const admin = new Pool({ connectionString: adminTarget.connectionString, max: 2 });
const runtime = new Pool({ connectionString: runtimeTarget.connectionString, max: 2 });
try {
  await migrate(admin);
  await ensureRuntimeLogin(admin, runtimeTarget.user);
  const summary = await seedDemo({ service: admin, runtime, clock: sysClock, generateId: randomUUID });
  await installAuthStub(admin);
  await upsertAuthUser(admin, {
    id: summary.principal.actorId, email: summary.owner.email, appMetadata: { tenant_id: summary.principal.tenantId },
  });
  const sessionId = await startAuthSession(admin, summary.principal.actorId);
  const token = await signDevToken(secret.data, { ...summary.principal, sessionId }, sysClock);
  console.log(formatSeedReport(summary, runtimeTarget));
  const keySecret = process.env.PUBLIC_BOOKING_KEY_SECRET;
  if (keySecret && keySecret.length >= 32) {
    const key = signBookingKey(keySecret, { tenantId: summary.principal.tenantId, pageId: summary.bookingPageId });
    const snippets = bookingPageSnippets(process.env.PUBLIC_BASE_URL ?? `http://localhost:${process.env.PORT ?? "8787"}`, key);
    console.log(`\nBooking page: ${snippets.bookingUrl}\nWidget snippet:\n${snippets.embedScript}`);
  } else console.log("\nSet PUBLIC_BOOKING_KEY_SECRET to print the demo booking page URL.");
  console.log(
    `\nDev JWT (7 days, tenant ${summary.principal.tenantId}; `
    + `the API accepts it only with JWT_MAX_TTL_SECONDS=604800):\n${token}`,
  );
} finally {
  await Promise.all([admin.end(), runtime.end()]);
}
