// enrichment.md E-1, E-2, E-4, E-8, E-11..E-13, E-16, E-18: single port and frozen tool allowlist.
import type { EnrichmentField, EnrichmentOp } from "@zs/contracts";

export const ENRICHMENT_TOOLS: Readonly<Record<EnrichmentOp, string>> = Object.freeze({ "company.enrich": "treg.companies.enrich" });
export const isAllowedTool = (toolId: string): boolean => Object.values(ENRICHMENT_TOOLS).includes(toolId);

export interface EnrichmentCall {
  readonly op: EnrichmentOp; readonly domain: string; readonly idempotencyKey: string;
  readonly priceCents: number; readonly tenantId: string;
}
export type EnrichmentFields = Readonly<Partial<Record<EnrichmentField, string>>>;
export type EnrichmentFailure = "rate_limited" | "provider_error" | "refused" | "route_max_cost" | "insufficient_balance";
export type EnrichmentOutcome =
  | {
    readonly status: "hit"; readonly callId: string; readonly provider: string;
    readonly costMicro: number; readonly fields: EnrichmentFields;
  }
  | { readonly status: "miss"; readonly callId: string | null; readonly provider: string | null; readonly costMicro: number }
  | { readonly status: "rejected"; readonly code: string; readonly callId: string | null; readonly costMicro: number }
  | {
    readonly status: "failed"; readonly kind: EnrichmentFailure; readonly code: string;
    readonly retryAfterS?: number; readonly callId: string | null; readonly costMicro: number;
  }
  | { readonly status: "uncertain"; readonly code: string }
  | { readonly status: "key_expired"; readonly callId: string | null };

export type EnrichmentLookup =
  | { readonly status: "charged"; readonly callId: string }
  | { readonly status: "not_found" }
  | { readonly status: "unknown"; readonly code: string };
export interface EnrichmentCallOptions { readonly signal?: AbortSignal }
export interface EnrichmentPort {
  readonly name: string; readonly dedupeWindowMs: number;
  run(call: EnrichmentCall, options?: EnrichmentCallOptions): Promise<EnrichmentOutcome>;
  lookup(
    input: { readonly callId: string | null; readonly idempotencyKey: string }, options?: EnrichmentCallOptions,
  ): Promise<EnrichmentLookup>;
  balance(options?: EnrichmentCallOptions): Promise<{ readonly balanceMicro: number }>;
  whoami(options?: EnrichmentCallOptions): Promise<{ readonly role: string }>;
}
export const TREG_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
