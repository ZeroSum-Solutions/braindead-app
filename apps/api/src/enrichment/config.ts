// Enrichment worker env (enrichment.md E-5, E-9, E-16). Never reads process.env.
import { z } from "zod";
import { parseEnrichmentEnv, type EnrichmentConfig } from "@zs/core";
import { int, problems } from "../env-schema.js";
import { assertPinnedTls, caCertSchema } from "../delivery/worker-kit.js";

const onSchema = z.object({
  ENRICHMENT_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  ENRICHMENT_WORKER_ID: z.string().min(1).max(200).default("enrichment"),
  ENRICHMENT_CLAIM_LIMIT: int(1, 50).default(5),
  ENRICHMENT_MAX_ATTEMPTS: int(1, 50).default(6),
  ENRICHMENT_PROVIDER_TIMEOUT_MS: int(1_000, 60_000).default(15_000),
  ENRICHMENT_INTERVAL_MS: int(1_000, 3_600_000).default(15_000),
  TREG_TOKEN: z.string().min(8).optional(),
  TREG_BASE_URL: z.url({ protocol: /^https$/ }).optional(),
});

export interface EnrichmentRunnerEnv {
  readonly serviceDatabaseUrl: string;
  readonly databaseCaCert: string | undefined;
  readonly workerId: string;
  readonly claimLimit: number;
  readonly maxAttempts: number;
  readonly providerTimeoutMs: number;
  readonly intervalMs: number;
  readonly enrichment: EnrichmentConfig;
  readonly tregToken: string | undefined;
  readonly tregBaseUrl: string | undefined;
}

export function parseEnrichmentRunnerEnv(env: Readonly<Record<string, string | undefined>>): EnrichmentRunnerEnv | null {
  if (env.ENRICHMENT_WORKER !== "on") return null;
  const parsed = onSchema.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid environment: ${problems(parsed.error)}`);
  const d = parsed.data;
  assertPinnedTls("ENRICHMENT_DATABASE_URL", d.ENRICHMENT_DATABASE_URL, d.DATABASE_CA_CERT);
  const enrichment = parseEnrichmentEnv(env);
  if (enrichment.provider === "treg" && d.TREG_TOKEN === undefined)
    throw new Error("Invalid environment: TREG_TOKEN is required when ENRICHMENT_PROVIDER=treg");
  return {
    serviceDatabaseUrl: d.ENRICHMENT_DATABASE_URL, databaseCaCert: d.DATABASE_CA_CERT,
    workerId: d.ENRICHMENT_WORKER_ID, claimLimit: d.ENRICHMENT_CLAIM_LIMIT, maxAttempts: d.ENRICHMENT_MAX_ATTEMPTS,
    providerTimeoutMs: d.ENRICHMENT_PROVIDER_TIMEOUT_MS, intervalMs: d.ENRICHMENT_INTERVAL_MS,
    enrichment, tregToken: d.TREG_TOKEN, tregBaseUrl: d.TREG_BASE_URL,
  };
}
