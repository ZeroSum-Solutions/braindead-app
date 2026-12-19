// enrichment.md E-5, E-8, E-9: injected config (core never reads process.env).
import { z } from "zod";

export const enrichmentConfigSchema = z.strictObject({
  provider: z.enum(["treg", "fake"]).optional(),
  archiveConfirmedOff: z.boolean().default(false),
  disabled: z.boolean().default(false),
  prices: z.strictObject({ "company.enrich": z.number().int().positive().max(10_000).default(5) }).default({ "company.enrich": 5 }),
  tenantDailyCap: z.number().int().positive().default(50),
  globalDailyCap: z.number().int().positive().default(200),
});
export type EnrichmentConfig = z.infer<typeof enrichmentConfigSchema>;
export type EnrichmentConfigInput = z.input<typeof enrichmentConfigSchema>;

export const enrichmentEnabled = (c: Pick<EnrichmentConfig, "provider" | "archiveConfirmedOff" | "disabled">) =>
  (c.provider === "treg" || c.provider === "fake") && c.archiveConfirmedOff && !c.disabled;

const pos = (raw: string | undefined) => (raw !== undefined && /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : undefined);

export function parseEnrichmentEnv(env: Readonly<Record<string, string | undefined>>): EnrichmentConfig {
  const [price, tenantDailyCap, globalDailyCap] = [
    pos(env.ENRICHMENT_PRICE_COMPANY_CENTS), pos(env.ENRICHMENT_TENANT_DAILY_CAP), pos(env.ENRICHMENT_GLOBAL_DAILY_CAP),
  ];
  return enrichmentConfigSchema.parse({
    provider: env.ENRICHMENT_PROVIDER === "treg" || env.ENRICHMENT_PROVIDER === "fake" ? env.ENRICHMENT_PROVIDER : undefined,
    archiveConfirmedOff: env.TREG_ARCHIVE_CONFIRMED_OFF === "true",
    disabled: env.ENRICHMENT_DISABLED !== undefined,
    ...(price ? { prices: { "company.enrich": price } } : {}),
    ...(tenantDailyCap ? { tenantDailyCap } : {}),
    ...(globalDailyCap ? { globalDailyCap } : {}),
  });
}
