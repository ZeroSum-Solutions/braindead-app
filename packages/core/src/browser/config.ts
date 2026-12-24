// Browser task configuration (injected, no process.env) and Vault/static credential resolvers (BT-8).
import { BROWSER_LIMITS, ValidationFailed } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { PROVIDER_FRAMING_TOKENS, priceUsage, type ModelPrices } from "../agents/cost.js";
import { asObj, qFirst, tryJson } from "../common.js";

export interface BrowserConfig {
  readonly stepPrice: number; readonly currency: string; readonly leaseMs: number; readonly stallGraceMs: number;
  readonly allowLoopback: boolean; readonly modelPrices: ModelPrices;
  /** BT-9: the largest model request of one step, and what it can cost at the dearest price (derived). */
  readonly stepMaxRequestBytes: number; readonly stepMaxOutputTokens: number; readonly stepModelReserveMicros: number;
}
export function browserConfig(
  input: Partial<Omit<BrowserConfig, "stepModelReserveMicros">>
    & Pick<BrowserConfig, "stepPrice" | "modelPrices" | "stepMaxRequestBytes" | "stepMaxOutputTokens">,
): BrowserConfig {
  const largest = { inputTokens: input.stepMaxRequestBytes + PROVIDER_FRAMING_TOKENS, outputTokens: input.stepMaxOutputTokens };
  const cfg: BrowserConfig = { currency: "usd", leaseMs: 120_000, stallGraceMs: 300_000, allowLoopback: false, ...input,
    stepModelReserveMicros: Math.max(...Object.keys(input.modelPrices).map((m) => priceUsage(input.modelPrices, m, largest))) };
  // A step's event must be able to report the largest usage that the step was allowed.
  if (largest.inputTokens > BROWSER_LIMITS.maxUsageTokens) throw new ValidationFailed("stepMaxRequestBytes is more than an event can report");
  if (largest.outputTokens > BROWSER_LIMITS.maxUsageTokens) throw new ValidationFailed("stepMaxOutputTokens is more than an event can report");
  if (Object.values(input.modelPrices).some((p) => !(p.inputMicrosPerMillionTokens >= 0 && p.outputMicrosPerMillionTokens >= 0)))
    throw new ValidationFailed("modelPrices must not be negative");
  // Else a run that names no limit of its own could never pay for one step (BT-9).
  if (cfg.stepModelReserveMicros > BROWSER_LIMITS.maxCostMicrosPerRunDefault)
    throw new ValidationFailed("A step may not cost more than a run's default limit");
  for (const [val, min, msg] of [
    [cfg.stepPrice, 1, "stepPrice must be a positive integer"],
    [cfg.stepMaxRequestBytes, 1, "stepMaxRequestBytes must be a positive integer"],
    [cfg.stepMaxOutputTokens, 1, "stepMaxOutputTokens must be a positive integer"],
    [cfg.stepModelReserveMicros, 1, "modelPrices must price a step above zero"],
    [cfg.leaseMs, 1000, "leaseMs must be at least 1000"],
    [cfg.stallGraceMs, 0, "stallGraceMs must not be negative"],
  ] as const) if (!Number.isSafeInteger(val) || val < min) throw new ValidationFailed(msg);
  return Object.freeze(cfg);
}
export interface BrowserCredentials { readonly username: string; readonly password: string }
export interface BrowserCredentialResolver {
  resolve(tx: Transaction, input: { tenantId: string; targetId: string; secretRef: string }): Promise<BrowserCredentials | null>;
}
/** Secret refs must sit under the tenant's own prefix; anything else is refused before lookup. */
export const secretPrefix = (tenantId: string) => `browser/${tenantId.toLowerCase()}/`;
export const createVaultCredentialResolver = (): BrowserCredentialResolver => ({
  async resolve(tx, { tenantId, secretRef }) {
    if (!secretRef.startsWith(secretPrefix(tenantId))) return null;
    const row = await qFirst<{ decrypted_secret: string }>(tx,
      "SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name=$1", [secretRef]);
    const parsed = row ? tryJson(row.decrypted_secret) : null, p = parsed?.ok ? asObj(parsed.value) : undefined;
    return typeof p?.username === "string" && typeof p.password === "string" ? { username: p.username, password: p.password } : null;
  },
});
export const createStaticCredentialResolver = (secrets: Readonly<Record<string, BrowserCredentials>>): BrowserCredentialResolver => ({
  resolve: async (_tx, { tenantId, secretRef }) => secretRef.startsWith(secretPrefix(tenantId)) ? secrets[secretRef] ?? null : null,
});
