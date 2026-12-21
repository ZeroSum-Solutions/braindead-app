// M5 Stripe client, webhook signature and env config (stripe.md S-2, S-3, S-9) against loopback fake Stripe.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkoutSessionForm, createStripeClient, mapError, parseStripeEnv, signStripeWebhook, STRIPE_DEFAULT_BASE_URL,
  STRIPE_WEBHOOK_TOLERANCE_MS, stripeEventSchema, StripeRequestFailed, stripeWebhookSecretSchema, verifyStripeWebhook,
  type CheckoutSessionRequest, type StripeConfig,
} from "../../src/index.js";
import { startFakeStripe, type FakeStripe, type FakeStripeBehaviour } from "./fake-stripe.js";

const START = Date.parse("2026-10-20T09:00:00.000Z"), T = Math.floor(START / 1000);
const sk = (m: "test" | "live" = "test", k: "sk" | "rk" = "sk") => [k, m, randomBytes(16).toString("hex")].join("_");
const whsec = () => ["whsec", randomBytes(24).toString("base64")].join("_");
const SK = sk(), OK = "https://app.haldenrowe.example/billing/done?state=ok&from=checkout";
const NO = "https://app.haldenrowe.example/billing/cancelled";
let stripe: FakeStripe;
beforeAll(async () => { stripe = await startFakeStripe({ secretKey: SK, clock: { now: () => new Date(START) } }); });
afterAll(async () => { await stripe?.close(); });

type Fetch = (input: string, init: RequestInit) => Promise<Response>;
const client = (over: Partial<StripeConfig> = {}, f?: Fetch) => createStripeClient({
  config: { secretKey: SK, baseUrl: stripe.url, successUrl: OK, cancelUrl: NO, ...over }, ...(f ? { fetch: f } : {}) });
const topUp = (over: Partial<CheckoutSessionRequest> = {}): CheckoutSessionRequest => ({
  tenantId: randomUUID(), topupId: randomUUID(), amount: 2500, currency: "usd",
  successUrl: OK, cancelUrl: NO, productName: "Message credit", expiresAt: T + 3600, ...over });
const open = () => ({ signal: new AbortController().signal });
async function obs<T>(work: () => Promise<T>) {
  const r0 = stripe.received.length, s0 = stripe.sessions.length, result = await work();
  return { result, received: stripe.received.slice(r0), sessions: stripe.sessions.slice(s0) };
}
async function fail(p: Promise<unknown>) {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(StripeRequestFailed);
  return e as StripeRequestFailed;
}
const sErr = (error: number, type: string, code?: string): FakeStripeBehaviour => ({ error, type, ...(code ? { code } : {}) });

describe("Checkout Session request and idempotency (S-2)", () => {
  it("posts exact ordered form, encodes reserved chars, toggles Stripe-Version, and handles idempotency", async () => {
    const inits: RequestInit[] = [], req = topUp();
    const { result, received, sessions } = await obs(() =>
      client({}, (u, i) => { inits.push(i); return fetch(u, i); }).createCheckoutSession(req, open()));
    const g = received[0]!;
    expect([received.length, g.method, g.path, g.headers.authorization, g.headers["content-type"], g.headers["idempotency-key"]])
      .toEqual([1, "POST", "/v1/checkout/sessions", `Bearer ${SK}`, "application/x-www-form-urlencoded", `zst-${req.topupId}`]);
    expect(g.headers).not.toHaveProperty("stripe-version");
    expect(g.entries).toEqual([
      ["mode", "payment"], ["line_items[0][quantity]", "1"], ["line_items[0][price_data][currency]", "usd"],
      ["line_items[0][price_data][unit_amount]", "2500"], ["line_items[0][price_data][product_data][name]", "Message credit"],
      ["success_url", OK], ["cancel_url", NO], ["client_reference_id", req.topupId],
      ["metadata[zs_tenant]", req.tenantId], ["metadata[zs_topup]", req.topupId],
      ["payment_intent_data[metadata][zs_tenant]", req.tenantId], ["payment_intent_data[metadata][zs_topup]", req.topupId],
      ["expires_at", String(req.expiresAt)],
    ]);
    expect([g.raw, result]).toEqual([checkoutSessionForm(req), { id: sessions[0]!.id, url: sessions[0]!.url }]);
    expect(inits[0]).toMatchObject({ method: "POST", redirect: "manual", signal: expect.any(AbortSignal) });
    expect(sessions[0]).toMatchObject({ amount_total: 2500, currency: "usd", client_reference_id: req.topupId,
      expires_at: req.expiresAt, metadata: { zs_tenant: req.tenantId, zs_topup: req.topupId }, livemode: false });
    expect(checkoutSessionForm(topUp({ topupId: "t-1", tenantId: "n-1", amount: 700, currency: "eur", expiresAt: 1_800_000_000,
      productName: "Credit & more = 100%", successUrl: "https://a.example/x?y=1&z=[2]" }))).toBe([
      "mode=payment", "line_items%5B0%5D%5Bquantity%5D=1", "line_items%5B0%5D%5Bprice_data%5D%5Bcurrency%5D=eur",
      "line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=700",
      "line_items%5B0%5D%5Bprice_data%5D%5Bproduct_data%5D%5Bname%5D=Credit%20%26%20more%20%3D%20100%25",
      "success_url=https%3A%2F%2Fa.example%2Fx%3Fy%3D1%26z%3D%5B2%5D", `cancel_url=${encodeURIComponent(NO)}`,
      "client_reference_id=t-1", "metadata%5Bzs_tenant%5D=n-1", "metadata%5Bzs_topup%5D=t-1",
      "payment_intent_data%5Bmetadata%5D%5Bzs_tenant%5D=n-1", "payment_intent_data%5Bmetadata%5D%5Bzs_topup%5D=t-1",
      "expires_at=1800000000"].join("&"));
    const v = await obs(() => client({ apiVersion: "2026-09-30.clover", baseUrl: `${stripe.url}//` })
      .createCheckoutSession(topUp({ amount: 999, productName: "Halden credit" }), open()));
    expect([v.received[0]!.path, v.received[0]!.headers["stripe-version"],
      v.received[0]!.form["line_items[0][price_data][product_data][name]"],
      v.received[0]!.form["line_items[0][price_data][unit_amount]"]])
      .toEqual(["/v1/checkout/sessions", "2026-09-30.clover", "Halden credit", "999"]);
    expect((await client().createCheckoutSession(topUp(), {})).id).toMatch(/^cs_test_/);

    const r2 = topUp(), rp = await obs(async () => [
      await client().createCheckoutSession(r2, open()), await client().createCheckoutSession(r2, open())]);
    expect([rp.received[1]!.raw, rp.received[1]!.headers["idempotency-key"], rp.sessions.length, rp.result[1]])
      .toEqual([rp.received[0]!.raw, rp.received[0]!.headers["idempotency-key"], 1, rp.result[0]]);
    const bad = await obs(() => fail(client().createCheckoutSession({ ...r2, amount: r2.amount + 1 }, open())));
    expect([bad.sessions.length, bad.result.code, bad.result.retry]).toEqual([0, "stripe_400_idempotency_error", false]);

    const c = client(), hr = topUp();
    let release!: () => void, arrived!: () => void;
    const reached = new Promise<void>((r) => { arrived = r; });
    stripe.queue({ hold: new Promise<void>((r) => { release = r; }), reached: () => arrived() });
    const first = c.createCheckoutSession(hr, open()); await reached;
    expect(await fail(c.createCheckoutSession(hr, open()))).toMatchObject({ code: "stripe_409_idempotency_key_in_use", retry: true });
    release(); expect(await c.createCheckoutSession(hr, open())).toEqual(await first);

    const lr = topUp(); stripe.queue("lose-reply");
    const lost = await obs(() => fail(c.createCheckoutSession(lr, open())));
    expect([lost.result.code, lost.result.retry, lost.sessions.length]).toEqual(["stripe_network", true, 1]);
    const retried = await obs(() => c.createCheckoutSession(lr, open()));
    expect([retried.sessions.length, retried.result]).toEqual([0, { id: lost.sessions[0]!.id, url: lost.sessions[0]!.url }]);
    const inv = topUp({ expiresAt: T + 60 }), e1 = await fail(c.createCheckoutSession(inv, open()));
    expect([e1.code, e1.retry, (await fail(c.createCheckoutSession(inv, open()))).code])
      .toEqual(["stripe_400_invalid_request_error", false, e1.code]);
  });
});

describe("failures, unreadable answers, and client config (S-2, S-9)", () => {
  it.each([
    ["drop", "drop", "stripe_network", true],
    ["409", sErr(409, "invalid_request_error", "lock_timeout"), "stripe_409_lock_timeout", true],
    ["429 code", sErr(429, "invalid_request_error", "rate_limit"), "stripe_429_rate_limit", true],
    ["429 empty", { respond: 429, raw: "" }, "stripe_429", true],
    ["500", sErr(500, "api_error"), "stripe_500_api_error", true],
    ["502 html", { respond: 502, raw: "<html>err</html>", headers: { "content-type": "text/html" } }, "stripe_502", true],
    ["503 empty", { respond: 503, raw: "" }, "stripe_503", true],
    ["500 huge", { huge: 70 * 1024, status: 500 }, "stripe_500", true],
    ["400 missing", sErr(400, "invalid_request_error", "parameter_missing"), "stripe_400_parameter_missing", false],
    ["400 type", sErr(400, "invalid_request_error"), "stripe_400_invalid_request_error", false],
    ["402", sErr(402, "card_error", "card_declined"), "stripe_402_card_declined", false],
    ["401", sErr(401, "invalid_request_error"), "stripe_401_invalid_request_error", false],
    ["403", sErr(403, "invalid_request_error", "secret_key_required"), "stripe_403_secret_key_required", false],
    ["404", { respond: 404, body: { error: { type: "invalid_request_error" } } }, "stripe_404_invalid_request_error", false],
    ["302", { respond: 302, raw: "", headers: { location: "https://elsewhere.example/v1/checkout/sessions" } }, "stripe_302", false],
  ] as Array<[string, FakeStripeBehaviour, string, boolean]>)("maps %s -> %s (retry=%s)", async (_, beh, code, retry) => {
    stripe.queue(beh);
    const { result: e, received, sessions } = await obs(() => fail(client().createCheckoutSession(topUp(), open())));
    expect([received.length, sessions.length, e.code, e.retry, e.message, e.name])
      .toEqual([1, 0, code, retry, `Stripe request failed: ${code}`, "StripeRequestFailed"]);
  });

  it("handles real 401, fetch error, abort, sanitized codes, unreadable 200s, and config checks", async () => {
    expect(await fail(client({ secretKey: sk() }).createCheckoutSession(topUp(), open())))
      .toMatchObject({ code: "stripe_401_invalid_request_error", retry: false });
    expect(await fail(client({}, () => Promise.reject(new TypeError("fetch failed"))).createCheckoutSession(topUp(), open())))
      .toMatchObject({ code: "stripe_network", retry: true });
    const ac = new AbortController(); ac.abort();
    expect(await fail(client().createCheckoutSession(topUp(), { signal: ac.signal })))
      .toMatchObject({ code: "stripe_network", retry: true });
    for (const [raw, code] of [["Weird-Code <script>!", "stripe_400_weirdcodescript"],
      ["x".repeat(200), `stripe_400_${"x".repeat(60)}`]] as const) {
      stripe.queue(sErr(400, "invalid_request_error", raw));
      expect((await fail(client().createCheckoutSession(topUp(), open()))).code).toBe(code);
    }
    const gid = () => `cs_test_${randomBytes(12).toString("hex")}`, u = "https://checkout.stripe.test/c/pay/x";
    for (const b of [{ respond: 200, body: { id: "pi_123", url: u } }, { respond: 200, body: { id: "cs_test_bad id!", url: u } },
      { respond: 200, body: { id: 42, url: u } }, { respond: 200, body: { id: gid(), url: "http://checkout.stripe.test/c/pay/x" } },
      { respond: 200, body: { id: gid() } }, { respond: 200, raw: "{not json" }, { respond: 200, raw: "" },
      { respond: 200, raw: "null" }, { huge: 64 * 1024 + 1 }] as FakeStripeBehaviour[]) {
      stripe.queue(b);
      const err = await fail(client().createCheckoutSession(topUp(), open()));
      expect(err).toMatchObject({ code: "stripe_unreadable_response", retry: true });
    }
    stripe.queue({ huge: 64 * 1024 });
    expect(await client().createCheckoutSession(topUp(), open())).toMatchObject({ id: expect.stringMatching(/^cs_test_/) });
    const id = gid(); stripe.queue({ respond: 201, body: { id, url: `https://checkout.stripe.test/c/pay/${id}`, extra: true } });
    expect(await client().createCheckoutSession(topUp(), open())).toEqual({ id, url: `https://checkout.stripe.test/c/pay/${id}` });

    const mk = (over: Partial<StripeConfig>) => () => client(over);
    expect(createStripeClient({ config: { secretKey: SK, successUrl: OK, cancelUrl: NO } }).config).toEqual({
      secretKey: SK, baseUrl: STRIPE_DEFAULT_BASE_URL, successUrl: OK, cancelUrl: NO,
      currency: "usd", minTopUp: 500, maxTopUp: 50_000, productName: "Message credit" });
    expect(STRIPE_DEFAULT_BASE_URL).toBe("https://api.stripe.com");
    for (const k of [sk("test"), sk("live"), sk("test", "rk"), sk("live", "rk")]) expect(client({ secretKey: k }).config.secretKey).toBe(k);
    const tail = randomBytes(16).toString("hex");
    for (const k of [["pk", "test", tail].join("_"), ["sk", "prod", tail].join("_"), ["sk", "test", "short"].join("_"),
      ["sk", "test", `${tail}!`].join("_"), "", ` ${sk()}`]) {
      expect(mk({ secretKey: k })).toThrow(/secretKey/);
      try { mk({ secretKey: k })(); } catch (e) { if (k) expect((e as Error).message).not.toContain(k.trim()); }
    }
    for (const [over, re] of [
      [{ baseUrl: "http://api.stripe.com" }, /baseUrl/], [{ baseUrl: "http://10.0.0.5:8080" }, /baseUrl/],
      [{ baseUrl: "ftp://api.stripe.com" }, /baseUrl/], [{ baseUrl: "not a url" }, /baseUrl/],
      [{ baseUrl: "https://user:pw@api.stripe.com" }, /baseUrl/], [{ successUrl: "http://app.haldenrowe.example/done" }, /successUrl/],
      [{ cancelUrl: "http://app.haldenrowe.example/cancel" }, /cancelUrl/],
      [{ minTopUp: 5000, maxTopUp: 4999 }, /minTopUp must not exceed maxTopUp/],
      [{ minTopUp: 60_000 }, /minTopUp must not exceed maxTopUp/], [{ minTopUp: 0 }, /minTopUp/],
      [{ maxTopUp: 1.5 }, /maxTopUp/], [{ maxTopUp: 100_000_001 }, /maxTopUp/], [{ currency: "USD" }, /currency/],
      [{ currency: "usdx" }, /currency/], [{ apiVersion: "latest" }, /apiVersion/],
      [{ productName: "" }, /productName/], [{ productName: "p".repeat(101) }, /productName/],
    ] as const) expect(mk(over)).toThrow(re);
    const extra = { secretKey: SK, successUrl: OK, cancelUrl: NO, extra: 1 } as StripeConfig;
    expect(() => createStripeClient({ config: extra })).toThrow(/Invalid Stripe config/);
    for (const bu of ["http://127.0.0.1:1234", "http://localhost:1234", "http://[::1]:1234", "https://stripe.proxy.example"])
      expect(client({ baseUrl: bu }).config.baseUrl).toBe(bu);
    expect(client({ successUrl: "http://localhost:3000/done", minTopUp: 5000, maxTopUp: 5000, apiVersion: "2026-09-30" }).config)
      .toMatchObject({ successUrl: "http://localhost:3000/done", minTopUp: 5000, maxTopUp: 5000, apiVersion: "2026-09-30" });
  });
});

describe("webhooks, env config, and error mapping (S-2, S-3, S-9)", () => {
  const CUR = whsec(), PREV = whsec(), OTHER = whsec(), NOW = new Date(START);
  const evt = (over: Record<string, unknown> = {}) => ({
    id: `evt_${randomBytes(12).toString("hex")}`, object: "event", type: "checkout.session.completed", livemode: false, created: T,
    data: { object: { id: "cs_test_abc", object: "checkout.session", payment_status: "paid", metadata: { zs_tenant: randomUUID() } } },
    ...over });
  const bytes = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v));
  const v1 = (h: string) => h.split(",v1=")[1]!;
  const verify = (h: string | undefined, body: Uint8Array, o: { now?: Date; previous?: string | undefined; toleranceMs?: number } = {}) =>
    verifyStripeWebhook({ secrets: { current: CUR, previous: "previous" in o ? o.previous : PREV },
      header: h, body, now: o.now ?? NOW, ...(o.toleranceMs === undefined ? {} : { toleranceMs: o.toleranceMs }) });
  const baseEnv = () => ({ STRIPE_SECRET_KEY: sk("test"), STRIPE_WEBHOOK_SECRET: whsec(),
    STRIPE_LIVEMODE: "false", STRIPE_SUCCESS_URL: OK, STRIPE_CANCEL_URL: NO });
  const envErr = (e: Record<string, string | undefined>) => {
    try { parseStripeEnv(e); } catch (x) { return (x as Error).message; }
    throw new Error("did not throw");
  };

  it("verifies HMAC signatures, header/body rejections, tolerance edges, and round-trips", () => {
    const p = evt({ extra: { nested: [1, 2] } }), body = bytes(p), hdr = signStripeWebhook(CUR, T, body);
    expect(verify(hdr, body)).toEqual({ ok: true, event: stripeEventSchema.parse(p), payload: p });
    expect(verify(signStripeWebhook(PREV, T, body), body).ok).toBe(true);
    expect(verify(signStripeWebhook(PREV, T, body), body, { previous: undefined })).toEqual({ ok: false, reason: "bad_signature" });
    const good = v1(hdr), bogus = randomBytes(32).toString("hex"), other = v1(signStripeWebhook(OTHER, T, body));
    for (const h of [`t=${T},v1=${bogus},v1=${other},v1=${good}`, `t=${T}, v0=${bogus}, v1=${good}, junk`, `v1=${good},t=${T}`])
      expect(verify(h, body).ok, h).toBe(true);
    const tamp = Buffer.from(body); tamp[tamp.length - 2] = tamp[tamp.length - 2]! ^ 1;
    for (const [h, b] of [[`t=${T},v1=${bogus},v1=${other}`, body], [hdr, tamp], [hdr, bytes({ ...p, livemode: true })],
      [hdr, bytes(JSON.stringify(p, null, 1))], [hdr, Buffer.concat([body, Buffer.from("\n")])],
      [signStripeWebhook(OTHER, T, body), body], [`t=${T + 1},v1=${good}`, body]] as const)
      expect(verify(h, b)).toEqual({ ok: false, reason: "bad_signature" });
    for (const h of [undefined, "", "garbage", `t=${T}`, `v1=${good}`, `t=,v1=${good}`, `t=abc,v1=${good}`, `t=-${T},v1=${good}`,
      `t=1234567890123,v1=${good}`, `t=${T},v1=${good.slice(0, 63)}`, `t=${T},v1=${good.toUpperCase()}`,
      `t=${T},v1=${"z".repeat(64)}`, `t=${T},v0=${good}`, `t=${T},v1=${good},${"x".repeat(4096)}`])
      expect(verify(h, body)).toEqual({ ok: false, reason: "missing_header" });
    expect(STRIPE_WEBHOOK_TOLERANCE_MS).toBe(300_000);
    for (const [off, tol, exp] of [[300_000, undefined, true], [-300_000, undefined, true], [300_001, undefined, "stale"],
      [-300_001, undefined, "stale"], [2000, 1000, "stale"], [2000, 2000, true]] as const) {
      const r = verify(hdr, body, { now: new Date(START + off), ...(tol ? { toleranceMs: tol } : {}) });
      expect(exp === true ? r.ok : r).toEqual(exp === true ? true : { ok: false, reason: exp });
    }
    expect(verify(signStripeWebhook(OTHER, T - 3600, body), body)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify(signStripeWebhook(CUR, T - 3600, body), body)).toEqual({ ok: false, reason: "stale" });
    for (const v of ["not json", "", "null", "[]", '"evt_x"', { ...p, id: "ev_123" }, { ...p, id: "evt_" },
      { ...p, id: "evt_bad id" }, { ...p, type: "" }, { ...p, type: "t".repeat(101) }, { ...p, livemode: "false" },
      { ...p, data: undefined }, { ...p, data: {} }, { ...p, data: { object: "cs_test_abc" } }, { ...p, data: { object: null } },
      ...(["id", "type", "livemode", "data"] as const).map((k) => { const { [k]: _, ...r } = p; return r; })]) {
      const b = bytes(v); expect(verify(signStripeWebhook(CUR, T, b), b)).toEqual({ ok: false, reason: "bad_event" });
    }
    const sec = whsec(), text = JSON.stringify({ id: "evt_1", note: "café ☕" });
    const want = `t=1800000000,v1=${createHmac("sha256", sec).update(`1800000000.${text}`, "utf8").digest("hex")}`;
    expect([signStripeWebhook(sec, 1_800_000_000, text), signStripeWebhook(sec, 1_800_000_000, Buffer.from(text)),
      signStripeWebhook(sec, 1_800_000_000, new Uint8Array(Buffer.from(text)))]).toEqual([want, want, want]);
    expect(signStripeWebhook(sec, 1_800_000_001, text)).not.toBe(want);
    expect(stripeWebhookSecretSchema.safeParse(sec).success).toBe(true);
    for (const bad of [["whsec", "short"].join("_"), ["wh", randomBytes(24).toString("hex")].join("_"), `${sec} `])
      expect(stripeWebhookSecretSchema.safeParse(bad).success).toBe(false);
  });

  it("parses env vars, validates secrets/livemode, and maps StripeRequestFailed without leaking codes", async () => {
    expect([parseStripeEnv({}), parseStripeEnv({ RESEND_API_KEY: "x", STRIPE_UNKNOWN: "y" }),
      parseStripeEnv({ STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "", STRIPE_LIVEMODE: undefined })]).toEqual([null, null, null]);
    const e = baseEnv();
    expect(parseStripeEnv(e)).toEqual({ client: { secretKey: e.STRIPE_SECRET_KEY, successUrl: OK, cancelUrl: NO },
      webhook: { livemode: false, secrets: { current: e.STRIPE_WEBHOOK_SECRET } } });
    const full = { ...e, STRIPE_SECRET_KEY: SK, STRIPE_WEBHOOK_PREVIOUS_SECRET: whsec(), STRIPE_CURRENCY: "eur",
      STRIPE_TOPUP_MIN: "1000", STRIPE_TOPUP_MAX: "20000", STRIPE_API_VERSION: "2026-09-30.clover", STRIPE_BASE_URL: stripe.url };
    const parsed = parseStripeEnv(full)!;
    const { received } = await obs(() => createStripeClient({ config: parsed.client })
      .createCheckoutSession(topUp({ currency: "eur" }), open()));
    expect([received[0]!.headers["stripe-version"], parsed.webhook.secrets.previous])
      .toEqual(["2026-09-30.clover", full.STRIPE_WEBHOOK_PREVIOUS_SECRET]);
    const empty = parseStripeEnv({ ...e, STRIPE_CURRENCY: "", STRIPE_BASE_URL: "", STRIPE_WEBHOOK_PREVIOUS_SECRET: "" })!;
    expect([empty.client, empty.webhook.secrets]).toEqual([
      expect.not.objectContaining({ currency: expect.anything(), baseUrl: expect.anything() }),
      expect.not.objectContaining({ previous: expect.anything() })]);
    const req = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_LIVEMODE", "STRIPE_SUCCESS_URL", "STRIPE_CANCEL_URL"] as const;
    for (const k of req) {
      const m: Record<string, string | undefined> = baseEnv(); delete m[k];
      expect(envErr(m)).toContain(k); expect(envErr({ ...m, [k]: "" })).toContain(k);
      expect(envErr({ STRIPE_TOPUP_MIN: "500" })).toContain(k);
    }
    for (const [over, name] of [
      [{ STRIPE_SECRET_KEY: ["pk", "test", randomBytes(16).toString("hex")].join("_") }, "STRIPE_SECRET_KEY"],
      [{ STRIPE_WEBHOOK_SECRET: ["whsec", "short"].join("_") }, "STRIPE_WEBHOOK_SECRET"],
      [{ STRIPE_WEBHOOK_PREVIOUS_SECRET: "nope" }, "STRIPE_WEBHOOK_PREVIOUS_SECRET"], [{ STRIPE_LIVEMODE: "yes" }, "STRIPE_LIVEMODE"],
      [{ STRIPE_SUCCESS_URL: "http://a.test/d" }, "STRIPE_SUCCESS_URL"],
      [{ STRIPE_CANCEL_URL: "javascript:alert(1)" }, "STRIPE_CANCEL_URL"],
      [{ STRIPE_BASE_URL: "http://api.stripe.com" }, "STRIPE_BASE_URL"], [{ STRIPE_CURRENCY: "USD" }, "STRIPE_CURRENCY"],
      [{ STRIPE_API_VERSION: "latest" }, "STRIPE_API_VERSION"], [{ STRIPE_TOPUP_MIN: "abc" }, "STRIPE_TOPUP_MIN"],
      [{ STRIPE_TOPUP_MIN: "0" }, "STRIPE_TOPUP_MIN"], [{ STRIPE_TOPUP_MAX: "12.5" }, "STRIPE_TOPUP_MAX"],
      [{ STRIPE_TOPUP_MAX: "100000001" }, "STRIPE_TOPUP_MAX"],
      [{ STRIPE_TOPUP_MIN: "5000", STRIPE_TOPUP_MAX: "4000" }, "STRIPE_TOPUP_MIN"],
    ] as const) expect(envErr({ ...e, ...over }), name).toMatch(new RegExp(`^Invalid environment: .*${name}`));
    const tail = randomBytes(16).toString("hex"), badK = ["sk", "test", `${tail}!`].join("_");
    for (const x of [{ ...e, STRIPE_SECRET_KEY: badK }, { ...e, STRIPE_WEBHOOK_SECRET: ["whsec", `${tail} b`].join("_") },
      { ...e, STRIPE_WEBHOOK_PREVIOUS_SECRET: ["whsec", `${tail}?`].join("_") }, { ...e, STRIPE_LIVEMODE: "true" },
      { ...e, STRIPE_CURRENCY: "USD" }, { ...e, STRIPE_TOPUP_MIN: "x" }]) {
      const m = envErr(x);
      expect(m).not.toContain(tail); expect(m).not.toContain(e.STRIPE_SECRET_KEY); expect(m).not.toContain(e.STRIPE_WEBHOOK_SECRET);
    }
    expect(envErr({ ...e, STRIPE_SECRET_KEY: sk("live"), STRIPE_LIVEMODE: "false" }))
      .toBe("Invalid environment: STRIPE_LIVEMODE does not match the mode of STRIPE_SECRET_KEY");
    for (const k of [sk("test"), sk("test", "rk")]) expect(envErr({ ...e, STRIPE_SECRET_KEY: k, STRIPE_LIVEMODE: "true" }))
      .toContain("STRIPE_LIVEMODE");
    for (const [kind, live] of [["sk", true], ["rk", true], ["rk", false]] as const)
      expect(parseStripeEnv({ ...e, STRIPE_SECRET_KEY: sk(live ? "live" : "test", kind), STRIPE_LIVEMODE: String(live) })?.webhook.livemode)
        .toBe(live);
    for (const [retry, status, code, msg, list] of [
      [true, 503, "Unavailable", "Service unavailable",
        ["stripe_network", "stripe_429_rate_limit", "stripe_503", "stripe_unreadable_response", "stripe_409_idempotency_key_in_use"]],
      [false, 500, "Internal", "Internal error",
        ["stripe_400_parameter_missing", "stripe_401_invalid_request_error", "stripe_402_card_declined", "stripe_400_idempotency_error"]],
    ] as const) for (const c of list)
      expect(mapError(new StripeRequestFailed(c, retry))).toEqual({ status, body: { error: { code, message: msg, details: {} } } });
    for (const [beh, st] of [[sErr(429, "invalid_request_error", "rate_limit"), 503],
      [sErr(402, "card_error", "card_declined"), 500]] as const) {
      stripe.queue(beh);
      const res = mapError(await fail(client().createCheckoutSession(topUp(), open())));
      expect(res.status).toBe(st); expect(JSON.stringify(res.body)).not.toMatch(/stripe|rate_limit|card_declined|429|402/i);
    }
  });
});
