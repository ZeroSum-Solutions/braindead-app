// Calendar runner env (google-calendar.md G-6..G-12). Never reads process.env.
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import { parseSealPrivateKey, type GoogleClientConfig } from "@zs/core";
import { assertCronBudgetFits, assertPinnedTls, caCertSchema, parseCronSwitch, workerBudget } from "../delivery/worker-kit.js";
import { googleClientFromVariables, googleClientVariables, sealKeyVariable, signingSecretVariable } from "./google-env.js";

const { budget, interval } = workerBudget(60_000);
const onSchema = z.object({
  CALENDAR_DATABASE_URL: z.string().min(1), DATABASE_CA_CERT: caCertSchema, ...googleClientVariables,
  GOOGLE_TOKEN_PRIVATE_KEY: sealKeyVariable(
    parseSealPrivateKey, "must be base64 of the DER PKCS#8 of an X25519 private key", "is required when CALENDAR_WORKER=on",
  ),
  GOOGLE_CHANNEL_SECRET: signingSecretVariable(),
  GOOGLE_WEBHOOK_URL: z.url({ protocol: /^https$/, error: "must be an https URL" }).optional(),
  GOOGLE_EVENT_TITLE: z.string().trim().min(1, "must not be blank").max(200, "must be at most 200 characters").optional(),
  CALENDAR_RUN_BUDGET_MS: budget, CALENDAR_INTERVAL_MS: interval,
});

export interface CalendarRunnerEnv {
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly client: GoogleClientConfig; readonly privateKey: KeyObject; readonly channelSecret: string;
  readonly webhookUrl: string | undefined; readonly eventTitle: string | undefined;
  readonly budgetMs: number; readonly intervalMs: number;
}
export interface CalendarEnv { readonly runner: CalendarRunnerEnv | null; readonly cronSecret: string | null }
export const assertCalendarCronFits = (r: CalendarRunnerEnv | null) => assertCronBudgetFits("CALENDAR_RUN_BUDGET_MS", r);

export const parseCalendarEnv = (env: Readonly<Record<string, string | undefined>>): CalendarEnv =>
  parseCronSwitch(env, "CALENDAR_WORKER", onSchema, (d) => {
    assertPinnedTls("CALENDAR_DATABASE_URL", d.CALENDAR_DATABASE_URL, d.DATABASE_CA_CERT);
    return {
      serviceDatabaseUrl: d.CALENDAR_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
      client: googleClientFromVariables(d), privateKey: d.GOOGLE_TOKEN_PRIVATE_KEY,
      channelSecret: d.GOOGLE_CHANNEL_SECRET, webhookUrl: d.GOOGLE_WEBHOOK_URL,
      eventTitle: d.GOOGLE_EVENT_TITLE, budgetMs: d.CALENDAR_RUN_BUDGET_MS, intervalMs: d.CALENDAR_INTERVAL_MS,
    };
  }, { stripEmpty: true });
