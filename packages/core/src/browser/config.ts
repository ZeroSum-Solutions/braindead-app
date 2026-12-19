// Browser task configuration (injected, no process.env) and Vault/static credential resolvers (BT-8).
import { ValidationFailed } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ModelPrices } from "../agents/cost.js";

export interface BrowserConfig {
  readonly stepPrice: number;
  readonly currency: string;
  readonly leaseMs: number;
  readonly stallGraceMs: number;
  readonly allowLoopback: boolean;
  readonly modelPrices: ModelPrices;
  readonly stepModelReserveMicros: number;
}

export function browserConfig(
  input: Partial<BrowserConfig> & Pick<BrowserConfig, "stepPrice" | "modelPrices" | "stepModelReserveMicros">,
): BrowserConfig {
  const cfg: BrowserConfig = { currency: "usd", leaseMs: 120_000, stallGraceMs: 300_000, allowLoopback: false, ...input };
  const checks: [number, number, string][] = [
    [cfg.stepPrice, 1, "stepPrice must be a positive integer"],
    [cfg.stepModelReserveMicros, 1, "stepModelReserveMicros must be a positive integer"],
    [cfg.leaseMs, 1000, "leaseMs must be at least 1000"],
    [cfg.stallGraceMs, 0, "stallGraceMs must not be negative"],
  ];
  for (const [val, min, msg] of checks) if (!Number.isSafeInteger(val) || val < min) throw new ValidationFailed(msg);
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
    const row = (await tx.query<{ decrypted_secret: string }>(
      "SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name=$1", [secretRef])).rows[0];
    if (!row) return null;
    try {
      const p = JSON.parse(row.decrypted_secret) as Record<string, unknown>;
      return typeof p.username === "string" && typeof p.password === "string" ? { username: p.username, password: p.password } : null;
    } catch { return null; }
  },
});

export const createStaticCredentialResolver = (secrets: Readonly<Record<string, BrowserCredentials>>): BrowserCredentialResolver => ({
  resolve: async (_tx, { tenantId, secretRef }) => secretRef.startsWith(secretPrefix(tenantId)) ? secrets[secretRef] ?? null : null,
});
