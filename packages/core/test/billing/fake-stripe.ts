// Loopback fake for Stripe POST /v1/checkout/sessions plus shared mock-HTTP helpers for fake-stripe-plans.ts.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const FAKE_STRIPE_WINDOW_MS = 86_400_000;
export type FakeStripeBehaviour =
  | "accept" | "lose-reply" | "drop"
  | { readonly respond: number; readonly body?: unknown; readonly raw?: string; readonly headers?: Readonly<Record<string, string>> }
  | { readonly error: number; readonly type: string; readonly code?: string }
  | { readonly huge: number; readonly status?: number }
  | { readonly hold: Promise<void>; readonly then?: FakeStripeBehaviour; readonly reached?: () => void };
export interface MockRequest {
  readonly method: string; readonly path: string; readonly headers: IncomingHttpHeaders;
  readonly raw: string; readonly entries: ReadonlyArray<readonly [string, string]>; readonly form: Readonly<Record<string, string>>;
}
export interface FakeStripeRequest extends MockRequest { readonly at: number }
export interface FakeStripeSession {
  readonly id: string; readonly object: "checkout.session"; readonly url: string; readonly livemode: boolean; readonly mode: string;
  readonly status: "open"; readonly payment_status: "unpaid"; readonly amount_total: number; readonly currency: string;
  readonly client_reference_id: string | null; readonly expires_at: number; readonly metadata: Readonly<Record<string, string>>;
  readonly success_url: string; readonly cancel_url: string;
}
export interface FakeStripe {
  readonly url: string; readonly received: readonly FakeStripeRequest[]; readonly sessions: readonly FakeStripeSession[];
  queue(...b: FakeStripeBehaviour[]): void; setFallback(b: FakeStripeBehaviour): void; close(): Promise<void>;
}

export const stripeErr = (type: string, message: string, extra: Readonly<Record<string, string>> = {}) =>
  ({ error: { type, message, ...extra } });
export const replyJson = (res: ServerResponse, status: number, body: unknown, headers: Readonly<Record<string, string>> = {}) => {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body ?? null));
};
const readBody = (req: IncomingMessage) => new Promise<string>((res, rej) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
  req.on("error", rej);
});
export async function listenMockServer(handler: (req: MockRequest, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => {
    res.on("error", () => {});
    void (async () => {
      const raw = await readBody(req), entries = [...new URLSearchParams(raw).entries()] as Array<[string, string]>;
      await handler({ method: req.method ?? "", path: (req.url ?? "/").split("?")[0] ?? "/",
        headers: req.headers, raw, entries, form: Object.fromEntries(entries) }, res);
    })().catch(() => { res.socket?.destroy(); });
  });
  server.on("connection", (s) => s.on("error", () => {}));
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); },
  };
}

const alnum = (n: number) => randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(n, "x").slice(0, n);
const hugeBody = (bytes: number) => {
  const id = `cs_test_${alnum(24)}`, head = `{"id":"${id}","url":"https://checkout.stripe.test/c/pay/${id}","pad":"`;
  return `${head}${"a".repeat(Math.max(0, bytes - head.length - 2))}"}`;
};
const bad = (msg: string, extra?: Record<string, string>) => ({ status: 400, body: stripeErr("invalid_request_error", msg, extra) });

export async function startFakeStripe(opts: {
  readonly secretKey: string; readonly clock: { now(): Date }; readonly windowMs?: number;
}): Promise<FakeStripe> {
  const windowMs = opts.windowMs ?? FAKE_STRIPE_WINDOW_MS, livemode = /^(sk|rk)_live_/.test(opts.secretKey);
  const now = () => opts.clock.now().getTime();
  const received: FakeStripeRequest[] = [], sessions: FakeStripeSession[] = [], script: FakeStripeBehaviour[] = [];
  const keys = new Map<string, { state: "processing" | "done"; raw: string; at: number; status?: number; response?: unknown }>();
  let fallback: FakeStripeBehaviour = "accept";

  const refusal = (r: FakeStripeRequest) => {
    if (r.path !== "/v1/checkout/sessions" || r.method !== "POST")
      return { status: 404, body: stripeErr("invalid_request_error", "Unrecognized request URL.") };
    if (r.headers.authorization !== `Bearer ${opts.secretKey}`)
      return { status: 401, body: stripeErr("invalid_request_error", "Invalid API Key provided.") };
    return String(r.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")
      ? null : bad("Invalid request body encoding.");
  };
  const invalid = (f: Readonly<Record<string, string>>) => {
    for (const k of ["mode", "success_url", "line_items[0][price_data][currency]", "line_items[0][price_data][unit_amount]"])
      if (!(k in f)) return bad(`Missing required param: ${k}.`, { code: "parameter_missing", param: k });
    if (!/^\d+$/.test(f["line_items[0][price_data][unit_amount]"]!))
      return bad("Invalid integer.", { code: "parameter_invalid_integer", param: "unit_amount" });
    if ("expires_at" in f) {
      const ahead = Number(f.expires_at) * 1000 - now();
      if (!/^\d+$/.test(f.expires_at!) || ahead < 1_800_000 || ahead > 86_400_000)
        return bad("expires_at out of range.", { param: "expires_at" });
    }
    return null;
  };
  const makeSession = (r: FakeStripeRequest): FakeStripeSession => {
    const f = r.form, id = `cs_${livemode ? "live" : "test"}_${alnum(24)}`;
    const metadata = Object.fromEntries(r.entries.flatMap(([k, v]) => /^metadata\[([^\]]+)\]$/.test(k) ? [[k.slice(9, -1), v]] : []));
    const s: FakeStripeSession = { id, object: "checkout.session", url: `https://checkout.stripe.test/c/pay/${id}`, livemode,
      mode: f.mode!, status: "open", payment_status: "unpaid", currency: f["line_items[0][price_data][currency]"]!,
      amount_total: Number(f["line_items[0][price_data][unit_amount]"]) * Number(f["line_items[0][quantity]"] ?? "1"),
      client_reference_id: f.client_reference_id ?? null, success_url: f.success_url!, cancel_url: f.cancel_url ?? "",
      expires_at: f.expires_at === undefined ? Math.floor(now() / 1000) + 86_400 : Number(f.expires_at), metadata };
    sessions.push(s); return s;
  };
  async function accept(r: FakeStripeRequest, res: ServerResponse, waits: Promise<void>[], loseReply: boolean): Promise<void> {
    const send = async (st: number, body: unknown, hdrs: Readonly<Record<string, string>> = {}) => {
      await Promise.all(waits); if (loseReply) res.socket?.destroy(); else replyJson(res, st, body, hdrs);
    };
    const refused = refusal(r);
    if (refused) return send(refused.status, refused.body);
    const key = typeof r.headers["idempotency-key"] === "string" ? r.headers["idempotency-key"] : null;
    if (key !== null) {
      const prev = keys.get(key); if (prev && now() - prev.at > windowMs) keys.delete(key);
      const rec = keys.get(key);
      if (rec?.state === "processing")
        return send(409, stripeErr("idempotency_error", "Idempotency key in use.", { code: "idempotency_key_in_use" }));
      if (rec?.state === "done") return rec.raw === r.raw
        ? send(rec.status!, rec.response, { "idempotent-replayed": "true" })
        : send(400, stripeErr("idempotency_error", "Idempotency key reused with different parameters."));
      keys.set(key, { state: "processing", raw: r.raw, at: r.at });
    }
    try { await Promise.all(waits); } catch (e) { if (key !== null) keys.delete(key); throw e; }
    const err = invalid(r.form), [status, response] = err ? [err.status, err.body] : [200, makeSession(r)];
    if (key !== null) keys.set(key, { state: "done", raw: r.raw, at: r.at, status, response });
    if (loseReply) res.socket?.destroy(); else replyJson(res, status, response);
  }
  async function act(b: FakeStripeBehaviour, r: FakeStripeRequest, res: ServerResponse, waits: Promise<void>[]): Promise<void> {
    if (b === "accept" || b === "lose-reply") return accept(r, res, waits, b === "lose-reply");
    if (b === "drop") { await Promise.all(waits); res.socket?.destroy(); return; }
    if ("hold" in b) { b.reached?.(); return act(b.then ?? "accept", r, res, [...waits, b.hold]); }
    await Promise.all(waits);
    if ("huge" in b) return replyJson(res, b.status ?? 200, hugeBody(b.huge));
    if ("error" in b) return replyJson(res, b.error, stripeErr(b.type, "Scripted failure.", b.code ? { code: b.code } : {}));
    return replyJson(res, b.respond, b.raw ?? b.body ?? "", b.headers);
  }
  const server = await listenMockServer(async (req, res) => {
    const full: FakeStripeRequest = { ...req, at: now() };
    received.push(full);
    await act(script.shift() ?? fallback, full, res, []);
  });
  return { url: server.url, received, sessions, queue(...b) { script.push(...b); }, setFallback(b) { fallback = b; }, close: server.close };
}
