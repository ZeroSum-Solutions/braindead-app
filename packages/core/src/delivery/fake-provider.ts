// M3d in-process fake provider with idempotency dedupe window and scripted outcomes.
import type { DeliveryChannel } from "@zs/contracts";
import type { DeliveryProvider, ProviderSendOutcome, ProviderSendRequest } from "./provider.js";

type Immediate = "accept" | "reject" | "fail" | "edge-fail" | "lose-reply" | "timeout" | "throw";
export type FakeBehaviour = Immediate | { readonly hold: Promise<void>; readonly then: Immediate; readonly reached?: () => void };
export interface FakeDelivery { readonly providerMessageId: string; readonly acceptedAt: number; readonly request: ProviderSendRequest }
export interface FakeProvider extends DeliveryProvider {
  queue(...behaviours: FakeBehaviour[]): void;
  readonly delivered: readonly FakeDelivery[];
  readonly calls: readonly ProviderSendRequest[];
  readonly lookups: readonly string[];
}

const SIMPLE: Readonly<Record<string, ProviderSendOutcome>> = {
  reject: { status: "rejected", code: "fake_rejected" },
  fail: { status: "failed", code: "fake_rate_limited" },
  "edge-fail": { status: "failed", code: "fake_rate_limited" },
  timeout: { status: "uncertain", code: "fake_timeout" },
};

export function createFakeProvider(options: {
  readonly clock: { now(): Date }; readonly name?: string; readonly dedupeWindowMs?: number;
  readonly outcomeWaitMs?: number; readonly lookup?: boolean; readonly channels?: readonly DeliveryChannel[];
}): FakeProvider {
  const dedupeWindowMs = options.dedupeWindowMs ?? 86_400_000;
  const accepted = new Map<string, FakeDelivery>();
  const delivered: FakeDelivery[] = [];
  const calls: ProviderSendRequest[] = [];
  const lookups: string[] = [];
  const script: FakeBehaviour[] = [];
  let seq = 0;
  const now = () => options.clock.now().getTime();
  const deliver = (request: ProviderSendRequest): FakeDelivery => {
    const rec = { providerMessageId: `fake-${++seq}`, acceptedAt: now(), request };
    accepted.set(request.idempotencyKey, rec);
    delivered.push(rec);
    return rec;
  };
  const repeat = (key: string) => {
    const rec = accepted.get(key);
    return rec && now() - rec.acceptedAt < dedupeWindowMs ? rec : undefined;
  };
  const act = async (b: FakeBehaviour, req: ProviderSendRequest): Promise<ProviderSendOutcome> => {
    if (typeof b === "object") {
      b.reached?.();
      await b.hold;
      const earlier = repeat(req.idempotencyKey);
      return earlier ? { status: "accepted", providerMessageId: earlier.providerMessageId } : act(b.then, req);
    }
    if (b === "accept") return { status: "accepted", providerMessageId: deliver(req).providerMessageId };
    if (b === "lose-reply") { deliver(req); return { status: "uncertain", code: "fake_reply_lost" }; }
    if (b === "throw") throw new Error("fake provider connection reset");
    return SIMPLE[b]!;
  };
  const provider: FakeProvider = {
    name: options.name ?? "fake", dedupeWindowMs,
    ...(options.outcomeWaitMs === undefined ? {} : { outcomeWaitMs: options.outcomeWaitMs }),
    queue: (...behaviours) => { script.push(...behaviours); },
    delivered, calls, lookups,
    async send(req) {
      calls.push(req);
      if (options.channels && !options.channels.includes(req.channel)) return { status: "rejected", code: "fake_channel" };
      if (script[0] === "edge-fail") return act(script.shift()!, req);
      const earlier = repeat(req.idempotencyKey);
      return earlier ? { status: "accepted", providerMessageId: earlier.providerMessageId } : act(script.shift() ?? "accept", req);
    },
  };
  if (options.lookup !== false) {
    provider.lookup = async (key) => {
      lookups.push(key);
      const rec = accepted.get(key);
      return rec ? { status: "accepted", providerMessageId: rec.providerMessageId } : { status: "not_found" };
    };
  }
  return provider;
}
