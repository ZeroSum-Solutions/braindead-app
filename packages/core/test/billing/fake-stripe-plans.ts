// Loopback fake for Stripe Hub plan endpoints (plans.md PL-5, PL-6, PL-10).
import { randomBytes } from "node:crypto";
import { listenMockServer, replyJson, stripeErr, type MockRequest } from "./fake-stripe.js";

export type FakePlanRequest = Omit<MockRequest, "entries">;
export interface FakeSubscription {
  id: string; object: "subscription"; customer: string; status: string; metadata: Record<string, string>;
  items: { object: "list"; data: Array<{ id: string; quantity: number; price: { id: string; lookup_key: string | null };
    current_period_end: number }> };
  start_date: number; created: number; trial_end: number | null; ended_at: number | null; canceled_at: number | null;
  cancel_at_period_end: boolean; cancel_at?: number | null;
}
export interface FakeStripePlans {
  readonly url: string; readonly received: readonly FakePlanRequest[]; readonly subscriptions: Map<string, FakeSubscription>;
  skewMs: number; fail(...statuses: number[]): void; close(): Promise<void>;
}

const err = (msg: string) => stripeErr("invalid_request_error", msg);
const hex = (n: number) => randomBytes(n).toString("hex").slice(0, n);

export async function startFakeStripePlans(
  opts: { readonly secretKeys: readonly string[]; readonly clock: () => Date },
): Promise<FakeStripePlans> {
  const state = { skewMs: 0 }, received: FakePlanRequest[] = [], failures: number[] = [];
  const subscriptions = new Map<string, FakeSubscription>(), keys = new Map<string, { raw: string; body: unknown }>();
  const stripeDate = () => new Date(opts.clock().getTime() + state.skewMs).toUTCString();
  const server = await listenMockServer((req, res) => {
    received.push({ method: req.method, path: req.path, headers: req.headers, raw: req.raw, form: req.form });
    if (!opts.secretKeys.some((k) => req.headers.authorization === `Bearer ${k}`)) return replyJson(res, 401, err("Invalid API Key."));
    const fail = failures.shift(); if (fail !== undefined) return replyJson(res, fail, err("Scripted failure."));
    if (req.method === "GET" && req.path.startsWith("/v1/subscriptions/")) {
      const found = subscriptions.get(decodeURIComponent(req.path.slice("/v1/subscriptions/".length)));
      return found ? replyJson(res, 200, found, { date: stripeDate() }) : replyJson(res, 404, err("No such subscription."));
    }
    if (req.method !== "POST") return replyJson(res, 404, err("Unrecognized request URL."));
    if (req.path === "/v1/checkout/sessions") {
      const key = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : null;
      const seen = key ? keys.get(key) : undefined;
      if (seen) return seen.raw === req.raw
        ? replyJson(res, 200, seen.body, { "idempotent-replayed": "true" })
        : replyJson(res, 400, err("Idempotency key reused with different parameters."));
      if (req.form.mode !== "subscription" || !req.form["line_items[0][price]"]) return replyJson(res, 400, err("Missing line_items."));
      const id = `cs_test_${hex(24)}`;
      const body = { id, object: "checkout.session", mode: "subscription", url: `https://checkout.stripe.test/c/pay/${id}` };
      if (key) keys.set(key, { raw: req.raw, body });
      return replyJson(res, 200, body);
    }
    if (req.path === "/v1/billing_portal/sessions") {
      if (!/^cus_/.test(req.form.customer ?? "")) return replyJson(res, 400, err("No such customer."));
      const id = `bps_test_${hex(24)}`;
      return replyJson(res, 200, {
        id, object: "billing_portal.session", url: `https://billing.stripe.test/p/session/${id}`, return_url: req.form.return_url,
      });
    }
    return replyJson(res, 404, err("Unrecognized request URL."));
  });
  return {
    url: server.url, received, subscriptions,
    get skewMs() { return state.skewMs; }, set skewMs(v: number) { state.skewMs = v; },
    fail(...statuses) { failures.push(...statuses); }, close: server.close,
  };
}
