// Shared pieces for M5 Stripe tests (docs/requirements/stripe.md). Fake pilot data only.
import { randomBytes, randomUUID } from "node:crypto";
import { createLocalStubSessionCheck, createStripeClient, type StripeClient, type StripeConfig, type StripePlansClient } from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import { createApp, createHs256Verifier, type StripeWebhookConfig } from "../src/app.js";
import { ORIGIN, SECRET, type ApiHarness } from "./helpers.js";

export const STRIPE_KEY = ["sk", "test", "x".repeat(24)].join("_");
export const STRIPE_LIVE_KEY = ["sk", "live", "y".repeat(24)].join("_");
export const STRIPE_WEBHOOK_SECRET = "whsec_" + randomBytes(24).toString("base64");
export const PREVIOUS_STRIPE_WEBHOOK_SECRET = "whsec_" + randomBytes(24).toString("base64");
export const SUCCESS_URL = "https://app.haldenrowe.example/billing/success";
export const CANCEL_URL = "https://app.haldenrowe.example/billing/cancel";
export const STRIPE_CONFIG: StripeConfig = {
  secretKey: STRIPE_KEY, baseUrl: "https://stripe.fake.test",
  successUrl: SUCCESS_URL, cancelUrl: CANCEL_URL, minTopUp: 500, maxTopUp: 50_000,
};

export interface StripeCall { url: string; headers: Record<string, string>; form: URLSearchParams; body: string }
type Answer = (call: StripeCall) => Response | Promise<Response>;

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function fakeStripe() {
  const calls: StripeCall[] = [];
  const sessions = new Map<string, { id: string; url: string }>();
  const queue: Answer[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const body = String(init.body);
    const req: StripeCall = { url, headers: { ...(init.headers as Record<string, string>) }, form: new URLSearchParams(body), body };
    calls.push(req);
    const next = queue.shift();
    if (next) return next(req);
    const key = req.headers["Idempotency-Key"]!;
    let session = sessions.get(key);
    if (!session) {
      const id = `cs_test_${randomUUID().replaceAll("-", "")}`;
      session = { id, url: `https://checkout.stripe.fake.test/c/pay/${id}` };
      sessions.set(key, session);
    }
    return json(200, session);
  };
  return {
    calls, sessions,
    answerNext: (answer: Answer) => { queue.push(answer); },
    client: (config: Partial<StripeConfig> = {}): StripeClient => createStripeClient({ config: { ...STRIPE_CONFIG, ...config }, fetch }),
  };
}

export function stripeApp(h: ApiHarness, opts: {
  clock: { now(): Date }; stripe?: StripeClient; stripePlans?: StripePlansClient;
  stripeWebhook?: StripeWebhookConfig; shopifyAppHandle?: string; db?: ScopedDatabase; onError?: (err: unknown) => void;
}) {
  return createApp({
    verifier: createHs256Verifier(SECRET, { clock: opts.clock }),
    sessionCheck: createLocalStubSessionCheck(h.database.db, opts.clock),
    clock: opts.clock, db: opts.db ?? h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
    ...(opts.stripe ? { stripe: opts.stripe } : {}), ...(opts.stripePlans ? { stripePlans: opts.stripePlans } : {}),
    ...(opts.stripeWebhook ? { stripeWebhook: opts.stripeWebhook } : {}),
    ...(opts.shopifyAppHandle ? { shopifyAppHandle: opts.shopifyAppHandle } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
}
