// Scheduled follow-up runner env (agents.md G-13, G-18..G-20). Never reads process.env.
import { CEREBRAS_DEFAULT_MODEL, DEEPSEEK_DEFAULT_MODEL, VENDOR_MODEL_PRICES, trimTrailingSlashes } from "@zs/core";
import { z } from "zod";
import { bookingKeySecretSchema, publicBaseUrlSchema } from "../config.js";
import { PLACEHOLDER_CRON_SECRET } from "../cron-common.js";
import { int, problems, switchSchema } from "../env-schema.js";
import { assertPinnedTls, caCertSchema, parseCronSwitch, workerBudget, type CronEnv } from "../delivery/worker-kit.js";

export { PLACEHOLDER_CRON_SECRET, assertPinnedTls as checkDatabaseUrl };

const { budget, interval } = workerBudget(300_000);
const onSchema = z.object({
  FOLLOWUP_DATABASE_URL: z.string().min(1), FOLLOWUP_SERVICE_DATABASE_URL: z.string().min(1), DATABASE_CA_CERT: caCertSchema,
  AGENT_MODEL_PERSONAL_DATA: z.string().optional(), FOLLOWUP_MODEL: z.string().optional(),
  AGENT_MODEL_NO_PERSONAL_DATA: z.string().optional(),
  CEREBRAS_API_KEY: z.string().min(1).optional(), CEREBRAS_MODEL: z.string().min(1).max(200).optional(),
  DEEPSEEK_API_KEY: z.string().min(1).optional(), DEEPSEEK_MODEL: z.string().min(1).max(200).optional(),
  FOLLOWUP_SLOT_MINUTES: int(5, 1440).default(60), FOLLOWUP_MAX_CANDIDATES: int(1, 100).default(3),
  FOLLOWUP_MODEL_TIMEOUT_MS: int(1_000, 60_000).default(5_000), FOLLOWUP_RUN_BUDGET_MS: budget, FOLLOWUP_INTERVAL_MS: interval,
  AGENT_STALL_AFTER_MS: int(60_000, 86_400_000).default(900_000),
  AGENT_TEMPLATED: switchSchema, AGENT_TEMPLATED_MAX_CANDIDATES: int(1, 1000).default(20),
});
const templatedSchema = z.object({ PUBLIC_BOOKING_KEY_SECRET: bookingKeySecretSchema, PUBLIC_BASE_URL: publicBaseUrlSchema });

export interface TemplatedRunnerEnv {
  readonly bookingKeySecret: string; readonly publicBaseUrl: string; readonly maxCandidatesPerRun: number;
}
export type PersonalDataChoice =
  | { readonly provider: "fake" } | { readonly provider: "cerebras"; readonly apiKey: string; readonly model: string };
export type NoPersonalDataChoice =
  | { readonly provider: "fake" } | { readonly provider: "deepseek"; readonly apiKey: string; readonly model: string };
export interface FollowUpRunnerEnv {
  readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined;
  readonly personalData: PersonalDataChoice; readonly noPersonalData: NoPersonalDataChoice | null;
  readonly stallAfterMs: number; readonly slotMinutes: number; readonly maxCandidatesPerRun: number;
  readonly modelTimeoutMs: number; readonly budgetMs: number; readonly intervalMs: number;
  readonly templated: TemplatedRunnerEnv | null;
}
export type FollowUpEnv = CronEnv<FollowUpRunnerEnv>;

function vendorChoice<P extends "cerebras" | "deepseek">(
  provider: P, lane: string, apiKey: string | undefined, modelVar: string, model: string,
): { readonly provider: P; readonly apiKey: string; readonly model: string } {
  if (apiKey === undefined)
    throw new Error(`Invalid environment: ${provider.toUpperCase()}_API_KEY is required for the ${lane} lane`);
  if (!Object.hasOwn(VENDOR_MODEL_PRICES, model))
    throw new Error(`Invalid environment: ${modelVar}=${model} has no price in the price table`);
  return { provider, apiKey, model };
}

export const parseFollowUpEnv = (env: Readonly<Record<string, string | undefined>>): FollowUpEnv =>
  parseCronSwitch(env, "FOLLOWUP_AGENT", onSchema, (d, raw) => {
    const loopback = [
      assertPinnedTls("FOLLOWUP_DATABASE_URL", d.FOLLOWUP_DATABASE_URL, d.DATABASE_CA_CERT),
      assertPinnedTls("FOLLOWUP_SERVICE_DATABASE_URL", d.FOLLOWUP_SERVICE_DATABASE_URL, d.DATABASE_CA_CERT),
    ].every(Boolean);
    const { AGENT_MODEL_PERSONAL_DATA: p1, FOLLOWUP_MODEL: p2, AGENT_MODEL_NO_PERSONAL_DATA: np } = d;
    if (p1 !== undefined && p2 !== undefined && p1 !== p2)
      throw new Error(
        "Invalid environment: AGENT_MODEL_PERSONAL_DATA and FOLLOWUP_MODEL disagree; set only AGENT_MODEL_PERSONAL_DATA",
      );
    const pName = p1 !== undefined ? "AGENT_MODEL_PERSONAL_DATA" : "FOLLOWUP_MODEL", pVal = p1 ?? p2;
    let personalData: PersonalDataChoice;
    if (pVal === undefined) throw new Error("Invalid environment: AGENT_MODEL_PERSONAL_DATA is required (fake or cerebras)");
    else if (pVal === "fake") personalData = { provider: "fake" };
    else if (pVal === "cerebras")
      personalData = vendorChoice("cerebras", "personal-data", d.CEREBRAS_API_KEY, "CEREBRAS_MODEL",
        d.CEREBRAS_MODEL ?? CEREBRAS_DEFAULT_MODEL);
    else if (pVal === "deepseek")
      throw new Error(`Invalid environment: ${pName}: DeepSeek cannot serve the personal-data lane; use cerebras`);
    else throw new Error(`Invalid environment: ${pName}: the personal-data lane takes fake or cerebras`);
    let noPersonalData: NoPersonalDataChoice | null = null;
    if (np === "fake") noPersonalData = { provider: "fake" };
    else if (np === "deepseek")
      noPersonalData = vendorChoice("deepseek", "no-personal-data", d.DEEPSEEK_API_KEY, "DEEPSEEK_MODEL",
        d.DEEPSEEK_MODEL ?? DEEPSEEK_DEFAULT_MODEL);
    else if (np !== undefined)
      throw new Error("Invalid environment: AGENT_MODEL_NO_PERSONAL_DATA: the no-personal-data lane takes fake or deepseek");
    if ((personalData.provider === "fake" || noPersonalData?.provider === "fake") && !loopback)
      throw new Error("Invalid environment: the fake model runs only against loopback databases");
    const tenantMaxMs = d.FOLLOWUP_MAX_CANDIDATES * d.FOLLOWUP_MODEL_TIMEOUT_MS;
    if (tenantMaxMs > d.FOLLOWUP_RUN_BUDGET_MS)
      throw new Error(
        "Invalid environment: FOLLOWUP_MAX_CANDIDATES × FOLLOWUP_MODEL_TIMEOUT_MS must fit in FOLLOWUP_RUN_BUDGET_MS",
      );
    if (d.AGENT_STALL_AFTER_MS <= tenantMaxMs + d.FOLLOWUP_RUN_BUDGET_MS)
      throw new Error(
        "Invalid environment: AGENT_STALL_AFTER_MS must exceed "
        + "FOLLOWUP_MAX_CANDIDATES × FOLLOWUP_MODEL_TIMEOUT_MS + FOLLOWUP_RUN_BUDGET_MS",
      );
    let templated: TemplatedRunnerEnv | null = null;
    if (d.AGENT_TEMPLATED === "on") {
      const tp = templatedSchema.safeParse(raw);
      if (!tp.success) throw new Error(`Invalid environment: AGENT_TEMPLATED=on: ${problems(tp.error)}`);
      templated = {
        bookingKeySecret: tp.data.PUBLIC_BOOKING_KEY_SECRET,
        publicBaseUrl: trimTrailingSlashes(tp.data.PUBLIC_BASE_URL),
        maxCandidatesPerRun: d.AGENT_TEMPLATED_MAX_CANDIDATES,
      };
    }
    return {
      runtimeDatabaseUrl: d.FOLLOWUP_DATABASE_URL, serviceDatabaseUrl: d.FOLLOWUP_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, personalData, noPersonalData,
      stallAfterMs: d.AGENT_STALL_AFTER_MS, slotMinutes: d.FOLLOWUP_SLOT_MINUTES,
      maxCandidatesPerRun: d.FOLLOWUP_MAX_CANDIDATES, modelTimeoutMs: d.FOLLOWUP_MODEL_TIMEOUT_MS,
      budgetMs: d.FOLLOWUP_RUN_BUDGET_MS, intervalMs: d.FOLLOWUP_INTERVAL_MS, templated,
    };
  });
