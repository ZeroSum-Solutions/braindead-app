// enrichment.md E-20: scripted in-memory EnrichmentPort with no network.
import { priceHeader } from "./treg.js";
import {
  TREG_DEDUPE_WINDOW_MS, type EnrichmentCall, type EnrichmentLookup, type EnrichmentOutcome, type EnrichmentPort,
} from "./port.js";

type ScriptItem = EnrichmentOutcome | (() => EnrichmentOutcome | Promise<EnrichmentOutcome>);
export interface FakeCallRecord<Seen = unknown> {
  readonly idempotencyKey: string; readonly capHeader: string; readonly tag: string;
  readonly input: Readonly<{ domain: string }>; readonly tool: string; readonly seen: Seen | undefined;
}
export interface FakeEnrichmentOptions<Seen = unknown> {
  readonly script?: readonly ScriptItem[]; readonly lookups?: readonly EnrichmentLookup[];
  readonly role?: string; readonly balanceMicro?: number; readonly dedupeWindowMs?: number;
  readonly onCall?: (call: EnrichmentCall) => Promise<Seen> | Seen;
}
export interface FakeEnrichment<Seen = unknown> extends EnrichmentPort {
  readonly calls: FakeCallRecord<Seen>[]; readonly lookupCalls: { callId: string | null; idempotencyKey: string }[];
  balanceMicro: number; role: string; script: ScriptItem[];
}

export function createFakeEnrichment<Seen = unknown>(options: FakeEnrichmentOptions<Seen> = {}): FakeEnrichment<Seen> {
  const fake: FakeEnrichment<Seen> = {
    name: "fake", dedupeWindowMs: options.dedupeWindowMs ?? TREG_DEDUPE_WINDOW_MS,
    calls: [], lookupCalls: [], balanceMicro: options.balanceMicro ?? 50_000_000, role: options.role ?? "agent",
    script: [...(options.script ?? [{ status: "miss", callId: null, provider: null, costMicro: 0 }])],
    async run(call) {
      const seen = options.onCall ? await options.onCall(call) : undefined;
      fake.calls.push({
        idempotencyKey: call.idempotencyKey, capHeader: priceHeader(call.priceCents), tag: call.tenantId,
        input: { domain: call.domain }, tool: "treg.companies.enrich", seen,
      });
      const next = fake.script.length > 1 ? fake.script.shift()! : fake.script[0]!;
      return typeof next === "function" ? next() : next;
    },
    async lookup(input) {
      fake.lookupCalls.push({ callId: input.callId, idempotencyKey: input.idempotencyKey });
      const queue = options.lookups ?? [{ status: "unknown", code: "lookup_unsupported" }];
      return queue[Math.min(fake.lookupCalls.length - 1, queue.length - 1)]!;
    },
    balance: async () => ({ balanceMicro: fake.balanceMicro }),
    whoami: async () => ({ role: fake.role }),
  };
  return fake;
}
