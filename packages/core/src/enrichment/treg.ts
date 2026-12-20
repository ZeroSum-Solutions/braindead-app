// enrichment.md E-1, E-2, E-11..E-13, E-18, E-20: Treg adapter and scripted fake. Never logs or keeps raw body.
import { ValidationFailed } from "@zs/contracts";
import { asObj, readLimitedText, tryJson, trimEndChar } from "../common.js";
import { minimizeOutput } from "./minimize.js";
import {
  ENRICHMENT_TOOLS, isAllowedTool, TREG_DEDUPE_WINDOW_MS, type EnrichmentCall, type EnrichmentCallOptions,
  type EnrichmentFailure, type EnrichmentLookup, type EnrichmentOutcome, type EnrichmentPort,
} from "./port.js";

export function priceHeader(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new ValidationFailed("Price must be a positive whole number of cents");
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
export const TREG_DEFAULT_BASE_URL = "https://api.treg.to";
const DEFAULT_PATHS = { call: "/v1/call", whoami: "/v1/whoami", balance: "/v1/balance", calls: "/v1/calls" };
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
export interface TregConfig {
  readonly token: string; readonly baseUrl?: string; readonly fetch?: typeof fetch;
  readonly clock: { now(): Date }; readonly timeoutMs?: number; readonly paths?: Partial<typeof DEFAULT_PATHS>;
}
const short = (text: unknown, fallback: string) =>
  typeof text === "string" && text.length > 0 ? text.replace(/[^a-z0-9_.:-]/gi, "_").slice(0, 60) : fallback;
const microHeader = (res: Response) => {
  const raw = res.headers.get("x-treg-cost-micro");
  const n = raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(n) ? n : 0;
};
/** JSON object of reply, `{}` for valid non-object, `null` when unreadable or oversized. */
async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const text = await readLimitedText(res, 1024 * 1024).catch(() => null);
  if (text === null) return null;
  const p = tryJson(text);
  return p.ok ? asObj(p.value) ?? {} : null;
}
export function createTregEnrichment(config: TregConfig): EnrichmentPort {
  if (!config.token) throw new ValidationFailed("A Treg token is required");
  const base = trimEndChar(config.baseUrl ?? TREG_DEFAULT_BASE_URL), baseUrl = new URL(base);
  if (baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && LOOPBACK.has(baseUrl.hostname)))
    throw new ValidationFailed("The Treg base URL must use HTTPS");
  const safe = (text: unknown, fallback: string) => {
    const b = short(text, fallback);
    return config.token && b.includes(config.token) ? fallback : b;
  };
  const paths = { ...DEFAULT_PATHS, ...config.paths }, doFetch = config.fetch ?? fetch, timeoutMs = config.timeoutMs ?? 15_000;
  const request = (path: string, init: RequestInit, options?: EnrichmentCallOptions, extra: Record<string, string> = {}) => {
    const signal = options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    return doFetch(`${base}${path}`, {
      ...init, redirect: "error", headers: { "X-Treg-Token": config.token, accept: "application/json", ...extra }, signal,
    });
  };
  const getJson = async (path: string, label: string, options?: EnrichmentCallOptions) => {
    const res = await request(path, { method: "GET" }, options);
    if (!res.ok) throw new Error(`${label}_http_${res.status}`);
    return (await readJson(res)) ?? {};
  };
  return {
    name: "treg", dedupeWindowMs: TREG_DEDUPE_WINDOW_MS,
    async run(call: EnrichmentCall, options): Promise<EnrichmentOutcome> {
      const tool = ENRICHMENT_TOOLS[call.op];
      if (!tool || !isAllowedTool(tool)) throw new ValidationFailed("That enrichment op is not allowed");
      const cap = priceHeader(call.priceCents);
      let res: Response;
      try {
        res = await request(paths.call, { method: "POST", body: JSON.stringify({ tool, input: { domain: call.domain } }) }, options, {
          "content-type": "application/json", "Idempotency-Key": call.idempotencyKey,
          "X-Treg-Route-Max-Cost": cap, "X-Treg-Meta": `tenant=${call.tenantId}, feature=${call.op}`,
        });
      } catch (error) {
        return { status: "uncertain", code: error instanceof Error && error.name === "TimeoutError"
          ? "provider_timeout" : "provider_unreachable" };
      }
      const costMicro = microHeader(res), callId = res.headers.get("x-treg-call-id"), { status } = res;
      if (status === 409) return { status: "uncertain", code: "in_flight" };
      if (status === 410) return { status: "key_expired", callId };
      const parsedBody = await readJson(res);
      if (parsedBody === null && res.ok) return { status: "uncertain", code: "unreadable_response" };
      const body = parsedBody ?? {}, errObj = asObj(body.error) ?? {};
      const code = safe(errObj.code ?? body.error ?? res.headers.get("x-treg-error-code"), `http_${status}`);
      if (res.ok) {
        const fields = minimizeOutput(body.output, config.clock.now());
        const provider = short(res.headers.get("x-treg-provider") ?? body.provider, "treg");
        const id = callId ?? (typeof body.call_id === "string" ? short(body.call_id, "") : "");
        if (!Object.keys(fields).length) return { status: "miss", callId: id || null, provider, costMicro };
        return id ? { status: "hit", callId: id, provider, costMicro, fields } : { status: "uncertain", code: "no_call_id" };
      }
      const retryRaw = Number(res.headers.get("retry-after"));
      const retryAfterS = Number.isFinite(retryRaw) && retryRaw > 0 ? Math.min(retryRaw, 86_400) : undefined;
      const fail = (kind: EnrichmentFailure) =>
        ({ status: "failed", kind, code, callId, costMicro, ...(retryAfterS ? { retryAfterS } : {}) }) as const;
      if (res.headers.get("x-treg-error") === "1" || status === 401 || status === 402 || status === 403)
        return fail(status === 402 || code === "insufficient_balance" ? "insufficient_balance"
          : code === "route_max_cost" ? "route_max_cost" : "refused");
      return status === 429 ? fail("rate_limited") : status >= 500 ? fail("provider_error")
        : { status: "rejected", code, callId, costMicro };
    },
    async lookup(input, options): Promise<EnrichmentLookup> {
      try {
        const path = input.callId
          ? `${paths.calls}/${encodeURIComponent(input.callId)}`
          : `${paths.calls}?idempotency_key=${encodeURIComponent(input.idempotencyKey)}`;
        const res = await request(path, { method: "GET" }, options);
        if (res.status === 404) return { status: "not_found" };
        if (!res.ok) return { status: "unknown", code: `http_${res.status}` };
        const body = (await readJson(res)) ?? {}, calls = Array.isArray(body.calls) ? body.calls : [body];
        const first = calls.find((e): e is Record<string, unknown> => {
          const r = asObj(e);
          return r !== undefined && (typeof r.id === "string" || typeof r.call_id === "string");
        });
        return first ? { status: "charged", callId: short(first.id ?? first.call_id, input.callId ?? "unknown") }
          : { status: "not_found" };
      } catch { return { status: "unknown", code: "lookup_failed" }; }
    },
    async balance(options) {
      const b = await getJson(paths.balance, "balance", options), micro = Number(b.balance_micro ?? b.balanceMicro);
      if (!Number.isSafeInteger(micro)) throw new Error("balance_unreadable");
      return { balanceMicro: micro };
    },
    async whoami(options) { return { role: short((await getJson(paths.whoami, "whoami", options)).role, "unknown") }; },
  };
}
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
      fake.calls.push({ idempotencyKey: call.idempotencyKey, capHeader: priceHeader(call.priceCents),
        tag: call.tenantId, input: { domain: call.domain }, tool: "treg.companies.enrich", seen });
      const next = fake.script.length > 1 ? fake.script.shift()! : fake.script[0]!;
      return typeof next === "function" ? next() : next;
    },
    async lookup(input) {
      fake.lookupCalls.push({ callId: input.callId, idempotencyKey: input.idempotencyKey });
      const queue = options.lookups ?? [{ status: "unknown", code: "lookup_unsupported" }];
      return queue[Math.min(fake.lookupCalls.length - 1, queue.length - 1)]!;
    },
    balance: async () => ({ balanceMicro: fake.balanceMicro }), whoami: async () => ({ role: fake.role }),
  };
  return fake;
}
