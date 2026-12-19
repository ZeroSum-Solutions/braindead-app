// Delivery runner env (resend.md R-9). Never reads process.env.
import { z } from "zod";
import { parseResendEnv, parseTwilioEnv, type ResendConfig, type TwilioConfig } from "@zs/core";
import { PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET } from "../config.js";
import { DELIVERY_CRON_BUDGET_LIMIT_MS, PLACEHOLDER_CRON_SECRET } from "../cron-common.js";
import { int } from "../env-schema.js";
import {
  assertCronBudgetFits, assertPinnedTls, caCertSchema, parseCronSwitch, workerBudget, type CronEnv,
} from "./worker-kit.js";

export { PLACEHOLDER_CRON_SECRET, DELIVERY_CRON_BUDGET_LIMIT_MS };

const { budget, interval } = workerBudget();
const onSchema = z.object({
  DELIVERY_DATABASE_URL: z.string().min(1), DATABASE_CA_CERT: caCertSchema,
  DELIVERY_WORKER_ID: z.string().min(1).max(200).default("delivery"),
  DELIVERY_PRICE_EMAIL: int(1, 1_000_000), DELIVERY_PRICE_SMS_SEGMENT: int(1, 1_000_000),
  DELIVERY_CURRENCY: z.string().regex(/^[a-z]{3}$/).default("usd"),
  UNSUBSCRIBE_TOKEN_SECRET: z.string().min(32, "UNSUBSCRIBE_TOKEN_SECRET must be at least 32 characters")
    .refine((v) => v !== PLACEHOLDER_UNSUBSCRIBE_TOKEN_SECRET, "UNSUBSCRIBE_TOKEN_SECRET is still the .env.example placeholder"),
  DELIVERY_UNSUBSCRIBE_BASE_URL: z.url({ protocol: /^https$/ }),
  DELIVERY_RUN_BUDGET_MS: budget, DELIVERY_INTERVAL_MS: interval,
  DELIVERY_CLAIM_LIMIT: int(1, 50).default(2), DELIVERY_PROVIDER_TIMEOUT_MS: int(1_000, 60_000).default(5_000),
  SMS_PROVIDER: z.enum(["none", "twilio"]).default("none"),
});

export interface DeliveryRunnerEnv {
  readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined; readonly workerId: string;
  readonly pricing: { readonly currency: string; readonly email: number; readonly smsSegment: number };
  readonly unsubscribe: { readonly secret: string; readonly baseUrl: string };
  readonly resend: ResendConfig; readonly twilio: TwilioConfig | null;
  readonly budgetMs: number; readonly claimLimit: number; readonly providerTimeoutMs: number; readonly intervalMs: number;
}
export type DeliveryEnv = CronEnv<DeliveryRunnerEnv>;

export const DELIVERY_STEP_DB_MS = 500;
export const DELIVERY_PASS_DB_MS = 1_000;
export const deliveryPassEstimateMs = (claimLimit: number, providerTimeoutMs: number) =>
  claimLimit * (providerTimeoutMs + DELIVERY_STEP_DB_MS) + DELIVERY_PASS_DB_MS;
export const assertDeliveryCronFits = (runner: DeliveryRunnerEnv | null) =>
  assertCronBudgetFits("DELIVERY_RUN_BUDGET_MS", runner);

export const parseDeliveryEnv = (env: Readonly<Record<string, string | undefined>>): DeliveryEnv =>
  parseCronSwitch(env, "DELIVERY_WORKER", onSchema, (d, raw) => {
    assertPinnedTls("DELIVERY_DATABASE_URL", d.DELIVERY_DATABASE_URL, d.DATABASE_CA_CERT);
    if (deliveryPassEstimateMs(d.DELIVERY_CLAIM_LIMIT, d.DELIVERY_PROVIDER_TIMEOUT_MS) > d.DELIVERY_RUN_BUDGET_MS)
      throw new Error(
        `Invalid environment: DELIVERY_CLAIM_LIMIT × (DELIVERY_PROVIDER_TIMEOUT_MS + ${DELIVERY_STEP_DB_MS} ms) `
        + `+ ${DELIVERY_PASS_DB_MS} ms must fit in DELIVERY_RUN_BUDGET_MS`,
      );
    return {
      serviceDatabaseUrl: d.DELIVERY_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT, workerId: d.DELIVERY_WORKER_ID,
      pricing: { currency: d.DELIVERY_CURRENCY, email: d.DELIVERY_PRICE_EMAIL, smsSegment: d.DELIVERY_PRICE_SMS_SEGMENT },
      unsubscribe: { secret: d.UNSUBSCRIBE_TOKEN_SECRET, baseUrl: d.DELIVERY_UNSUBSCRIBE_BASE_URL },
      resend: parseResendEnv(raw), twilio: d.SMS_PROVIDER === "twilio" ? parseTwilioEnv(raw) : null,
      budgetMs: d.DELIVERY_RUN_BUDGET_MS, claimLimit: d.DELIVERY_CLAIM_LIMIT,
      providerTimeoutMs: d.DELIVERY_PROVIDER_TIMEOUT_MS, intervalMs: d.DELIVERY_INTERVAL_MS,
    };
  });
