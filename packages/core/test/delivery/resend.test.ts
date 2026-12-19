// M5 Resend adapter and webhook verification (docs/requirements/resend.md R-1..R-8).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyResendResponse, createResendProvider, parseResendEnv, RESEND_DEDUPE_WINDOW_MS,
  RESEND_WEBHOOK_TOLERANCE_MS, resendConfigSchema, resendEmailEventSchema, resendSuppressionReason,
  resendWebhookSecretSchema, signResendWebhook, verifyResendWebhook,
  type DeliveryProvider, type ProviderSendRequest, type ResendConfig,
} from "../../src/index.js";
import { checkCommonHttpFaults, gate, observeServer, startFakeResend, type FakeResend } from "./fakes.js";
import { captureError, manualClock } from "./helpers.js";

const apiKey = () => `re_test_${randomBytes(16).toString("hex")}`;
const API_KEY = apiKey();
const FROM = "Halden & Rowe <bookings@haldenrowe.example>";
const UNSUB = "<https://api.example.test/public/v1/unsubscribe/zsu1_token>";
const clock = manualClock();
let server: FakeResend;
beforeAll(async () => { server = await startFakeResend({ apiKey: API_KEY, clock }); });
afterAll(async () => { await server?.close(); });

const req = (over: Partial<ProviderSendRequest> = {}): ProviderSendRequest => ({
  idempotencyKey: `zsd-${randomUUID()}`, channel: "email", to: "guest@haldenrowe.example",
  subject: "Your booking", text: "Thanks for booking with Halden & Rowe.",
  headers: { "List-Unsubscribe": UNSUB, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  tenantId: randomUUID(), deliveryId: randomUUID(), ...over,
});
const open = () => ({ signal: new AbortController().signal });
const prov = (over: Partial<ResendConfig> = {}, f?: (i: string, init: RequestInit) => Promise<Response>): DeliveryProvider =>
  createResendProvider({ config: { apiKey: API_KEY, from: FROM, baseUrl: server.url, ...over }, ...(f ? { fetch: f } : {}) });
const obs = <T>(work: () => Promise<T>) => observeServer(server, work);

describe("request and idempotency (R-2, R-4, R-5)", () => {
  it("posts JSON email with fixed field order, headers, tags and redirect:manual", async () => {
    const inits: RequestInit[] = [];
    const sent = req();
    const p = prov({ replyTo: "front-desk@haldenrowe.example", baseUrl: `${server.url}/` }, (i, init) => {
      inits.push(init); return fetch(i, init);
    });
    const { result, received, delivered } = await obs(() => p.send(sent, open()));
    const got = received[0]!;
    expect([received.length, got.method, got.path, got.headers.authorization, got.headers["idempotency-key"],
      got.headers["content-type"], got.headers["user-agent"]]).toEqual([
      1, "POST", "/emails", `Bearer ${API_KEY}`, sent.idempotencyKey, "application/json", "zs-business-delivery",
    ]);
    expect(got.body).toEqual({
      from: FROM, to: [sent.to], subject: sent.subject, text: sent.text, headers: sent.headers,
      reply_to: "front-desk@haldenrowe.example",
      tags: [{ name: "zs_tenant", value: sent.tenantId }, { name: "zs_delivery", value: sent.deliveryId }],
    });
    expect(Object.keys(got.body as object)).toEqual(["from", "to", "subject", "text", "headers", "reply_to", "tags"]);
    expect(inits[0]).toMatchObject({ method: "POST", redirect: "manual" });
    expect(inits[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({ status: "accepted", providerMessageId: delivered[0]!.id });

    const bare = req();
    const r2 = await obs(async () => [await prov().send(bare, open()), await prov().send(bare, open())]);
    expect(r2.received[0]!.body).not.toHaveProperty("reply_to");
    expect([r2.received[1]!.raw, r2.delivered.length]).toEqual([r2.received[0]!.raw, 1]);
    expect(r2.result).toEqual(Array(2).fill({ status: "accepted", providerMessageId: r2.delivered[0]!.id }));
    const d = {
      name: "resend", dedupeWindowMs: 86_400_000,
    };
    expect([prov(), prov({ name: "resend-eu", dedupeWindowMs: 60_000 })])
      .toEqual([expect.objectContaining(d), expect.objectContaining({ name: "resend-eu", dedupeWindowMs: 60_000 })]);
    expect(prov().lookup).toBeUndefined();
  });

  it("replays inside 24h, resets after, and returns uncertain on 409 conflicts", async () => {
    const [p, sent] = [prov(), req()];
    const first = await p.send(sent, open());
    clock.advance(RESEND_DEDUPE_WINDOW_MS - 1);
    const repeat = await obs(() => p.send(sent, open()));
    expect([repeat.result, repeat.delivered.length]).toEqual([first, 0]);
    clock.advance(2);
    const late = await obs(() => p.send(sent, open()));
    expect(late.delivered).toHaveLength(1);
    expect(late.result).not.toEqual(first);

    const k = req();
    await p.send(k, open());
    const diff = await obs(() => p.send({ ...k, text: "Different text" }, open()));
    const conflict = { status: "uncertain", code: "resend_409_invalid_idempotent_request" };
    expect([diff.result, diff.delivered.length]).toEqual([conflict, 0]);
    expect(await prov({ from: "Other <other@haldenrowe.example>" }).send(k, open())).toEqual(conflict);

    const [conc, g, before] = [req(), gate(), server.delivered.length];
    server.queue({ hold: g.wait, reached: g.reached });
    const p1 = p.send(conc, open());
    await g.arrived;
    expect(await p.send(conc, open())).toEqual({ status: "uncertain", code: "resend_409_concurrent_idempotent_requests" });
    expect(server.delivered.length).toBe(before);
    g.release();
    const accepted = await p1;
    expect(server.delivered.length).toBe(before + 1);
    expect(await p.send(conc, open())).toEqual(accepted);
  });
});

describe("classification and network faults (R-3)", () => {
const err = (s: number, name: string) => ({ statusCode: s, name, message: "x" });
const id = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c";
const httpCases: [number, unknown, unknown][] = [
  [200, { id }, { status: "accepted", providerMessageId: id }],
  [201, { id: "created-id" }, { status: "accepted", providerMessageId: "created-id" }],
  ...[{}, { id: "" }, { id: "has space" }, { id: 42 }].map((b): [number, unknown, unknown] =>
    [200, b, { status: "uncertain", code: "resend_unreadable_success" }]),
  ...([[400, "validation_error"], [413, "payload_too_large"], [422, "validation_error"]] as const)
    .map(([s, n]): [number, unknown, unknown] => [s, err(s, n), { status: "rejected", code: `resend_${s}_${n}` }]),
  ...([[401, "missing_api_key"], [403, "invalid_api_key"], [404, "not_found"], [429, "rate_limit_exceeded"],
    [429, "daily_quota_exceeded"]] as const).map(([s, n]): [number, unknown, unknown] =>
    [s, err(s, n), { status: "failed", code: `resend_${s}_${n}` }]),
  ...([[408, "request_timeout"], [409, "invalid_idempotent_request"], [409, "concurrent_idempotent_requests"],
    [500, "internal_server_error"], [503, "service_unavailable"]] as const).map(([s, n]): [number, unknown, unknown] =>
    [s, err(s, n), { status: "uncertain", code: `resend_${s}_${n}` }]),
  [502, "<html>Bad gateway</html>", { status: "uncertain", code: "resend_502" }],
];
  it.each(httpCases)("%i %j over HTTP", async (status, body, expected) => {
    server.queue(typeof body === "string" ? { respond: status, raw: body } : { respond: status, body });
    const { result, received, delivered } = await obs(() => prov().send(req(), open()));
    expect([result, received.length, delivered.length]).toEqual([expected, 1, 0]);
  });

  it("handles redirects, auth/path errors, error name cleaning and network faults", async () => {
    server.queue({ respond: 302, headers: { location: `${server.url}/emails` } });
    expect((await obs(() => prov().send(req(), open()))).result).toEqual({ status: "uncertain", code: "resend_302" });
    expect((await obs(() => prov({ apiKey: apiKey() }).send(req(), open()))).result)
      .toEqual({ status: "failed", code: "resend_403_invalid_api_key" });
    expect(await prov({ baseUrl: `${server.url}/v9` }).send(req(), open())).toEqual({ status: "failed", code: "resend_404_not_found" });
    for (const [s, b, exp] of [
      [429, { name: "Rate-Limit Exceeded!" }, { status: "failed", code: "resend_429_ratelimitexceeded" }],
      [429, { name: "!!!" }, { status: "failed", code: "resend_429" }], [422, { name: 7 }, { status: "rejected", code: "resend_422" }],
      [500, null, { status: "uncertain", code: "resend_500" }], [100, null, { status: "uncertain", code: "resend_100" }],
      [422, { name: "x".repeat(100) }, { status: "rejected", code: `resend_422_${"x".repeat(60)}` }],
      [200, { id: "x".repeat(501) }, { status: "uncertain", code: "resend_unreadable_success" }],
    ] as const) expect(classifyResendResponse(s, b)).toEqual(exp);

    await checkCommonHttpFaults({
      prefix: "resend", server, makeProvider: (baseUrl) => prov(baseUrl ? { baseUrl } : {}), makeRequest: req,
      huge: { field: "id", val: "at-limit", errStatus: 422, errExpected: { status: "rejected", code: "resend_422" } },
    });
    const [p, lostReq] = [prov(), req()]; server.queue("lose-reply");
    const lost = await obs(() => p.send(lostReq, open()));
    expect([lost.result.status, lost.delivered.length, /^resend_network/.test((lost.result as { code: string }).code),
      await p.send(lostReq, open())]).toEqual(["uncertain", 1, true, { status: "accepted", providerMessageId: lost.delivered[0]!.id }]);
  });
});

describe("refusals, config and env (R-1, R-4, R-6)", () => {
  const unsubOnly = { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  const h = req().headers;
  it.each([
    ["SMS", { channel: "sms", subject: null, headers: {} }, "channel_not_email"],
    ["null subj", { subject: null }, "invalid_subject"], ["empty subj", { subject: "" }, "invalid_subject"],
    ["CRLF subj", { subject: "Hi\r\nBcc: x@example.test" }, "invalid_subject"],
    ["no unsub", { headers: unsubOnly }, "unsubscribe_missing"],
    ["http unsub", { headers: { ...unsubOnly, "List-Unsubscribe": "<http://api.example.test/u/x>" } }, "unsubscribe_missing"],
    ["mailto unsub", { headers: { ...unsubOnly, "List-Unsubscribe": "<mailto:stop@haldenrowe.example>" } }, "unsubscribe_missing"],
    ["no unsub-post", { headers: { "List-Unsubscribe": UNSUB } }, "unsubscribe_missing"],
    ["bad unsub-post", { headers: { "List-Unsubscribe": UNSUB, "List-Unsubscribe-Post": "OneClick" } }, "unsubscribe_missing"],
    ["CRLF hdr", { headers: { ...h, "X-Note": "a\r\nBcc: x@example.test" } }, "invalid_header"],
    ["LF hdr", { headers: { ...h, "X-Note": "a\nb" } }, "invalid_header"],
    ["Bcc hdr", { headers: { ...h, Bcc: "x@example.test" } }, "invalid_header"],
    ["reply-to hdr", { headers: { ...h, "reply-to": "x@example.test" } }, "invalid_header"],
    ["bad hdr name", { headers: { ...h, "X Bad": "1" } }, "invalid_header"],
    ["long hdr", { headers: { ...h, "X-Long": "x".repeat(2001) } }, "invalid_header"],
    ["empty key", { idempotencyKey: "" }, "invalid_idempotency_key"],
    ["space key", { idempotencyKey: "zsd- 1" }, "invalid_idempotency_key"],
    [">256 key", { idempotencyKey: "k".repeat(257) }, "invalid_idempotency_key"],
    ["2 to", { to: "a@haldenrowe.example, b@haldenrowe.example" }, "invalid_recipient"],
    ["no @", { to: "guest" }, "invalid_recipient"],
    ["display to", { to: "Guest <guest@haldenrowe.example>" }, "invalid_recipient"],
    ["dot tag", { tenantId: "tenant.one" }, "invalid_tag"],
  ] as const)("refuses %s before HTTP", async (_label, over, code) => {
    const { result, received } = await obs(() => prov().send(req(over), open()));
    expect([result, received.length]).toEqual([{ status: "rejected", code: `resend_${code}` }, 0]);
  });

  it("accepts 256-char key + extra headers, validates config/env and hides secrets", async () => {
    const sent = req({ idempotencyKey: "k".repeat(256), headers: { ...h, "X-Entity-Ref-ID": "abc" } });
    const ok = await obs(() => prov().send(sent, open()));
    expect([ok.result.status, (ok.received[0]!.body as { headers: unknown }).headers]).toEqual(["accepted", sent.headers]);
    const base = { apiKey: API_KEY, from: FROM };
    const problem = (cfg: unknown) => captureError(() => createResendProvider({ config: cfg as ResendConfig }));
    expect(resendConfigSchema.parse(base)).toEqual({
      ...base, baseUrl: "https://api.resend.com", name: "resend", dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS,
    });
    const badCfg: [Record<string, unknown>, RegExp][] = [
      [{ baseUrl: "http://api.resend.example" }, /https/], [{ baseUrl: "ftp://api.resend.example" }, /https/],
      [{ baseUrl: "https://u:p@api.resend.example" }, /credentials/], [{ baseUrl: "not a url" }, /must be a URL/],
      [{ dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS + 1 }, /dedupeWindowMs/], [{ dedupeWindowMs: 0 }, /dedupeWindowMs/],
      [{ from: "H <a@b.example>\nBcc: x@e.test" }, /from/], [{ from: "Halden & Rowe" }, /address/],
      [{ replyTo: "a@b.example\r\n" }, /replyTo/], [{ extra: true }, /extra/],
    ];
    for (const [patch, re] of badCfg) expect(problem({ ...base, ...patch })).toMatch(re);
    for (const url of ["http://127.0.0.1:9", "http://localhost:9", "https://api.resend.example"])
      expect(() => createResendProvider({ config: { ...base, baseUrl: url } })).not.toThrow();
    expect(createResendProvider({ config: { ...base, dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS } }).dedupeWindowMs)
      .toBe(RESEND_DEDUPE_WINDOW_MS);
    const key = apiKey();
    for (const cfg of [{ apiKey: key, from: "no address" }, { apiKey: `${key} x`, from: FROM }, { apiKey: `${key}\n`, from: FROM },
      { apiKey: key, from: FROM, baseUrl: `http://${key}.example` }, { apiKey: key.slice(0, 5), from: FROM }]) {
      const msg = problem(cfg);
      expect(msg).toMatch(/^Invalid Resend config: /);
      expect([msg.includes(cfg.apiKey.trim()), msg.includes(key.slice(8, 20))]).toEqual([false, false]);
    }
    expect(() => parseResendEnv({})).toThrow("Invalid environment: RESEND_API_KEY, RESEND_FROM");
    expect(() => parseResendEnv({ RESEND_API_KEY: key })).toThrow("Invalid environment: RESEND_FROM");
    expect(parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: FROM, X: "1" })).toEqual({ apiKey: key, from: FROM });
    expect(parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: FROM, RESEND_REPLY_TO: "d@haldenrowe.example",
      RESEND_BASE_URL: "http://127.0.0.1:4010" })).toEqual({ apiKey: key, from: FROM, replyTo: "d@haldenrowe.example",
      baseUrl: "http://127.0.0.1:4010" });
    const host = `mail-${randomBytes(6).toString("hex")}.example`;
    const msg = captureError(() => parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: "bad-val", RESEND_BASE_URL: `http://${host}` }));
    expect(msg).toMatch(/^Invalid environment: .*RESEND_FROM.*RESEND_BASE_URL/);
    for (const s of [key, "bad-val", host]) expect(msg).not.toContain(s);
    const short = captureError(() => parseResendEnv({ RESEND_API_KEY: "re_x", RESEND_FROM: FROM }));
    expect([/RESEND_API_KEY/.test(short), short.includes("re_x")]).toEqual([true, false]);
  });
});

describe("webhook verification and suppression events (R-7, R-8)", () => {
  const sec = () => `whsec_${randomBytes(32).toString("base64")}`;
  const [current, wClock] = [sec(), manualClock()];
  const nowS = () => Math.floor(wClock.now().getTime() / 1000);
  const event = {
    type: "email.bounced", data: { email_id: randomUUID(), to: ["guest@haldenrowe.example"], bounce: { type: "Permanent" } },
  };
  const body = Buffer.from(JSON.stringify(event));
  const msgId = () => `msg_${randomBytes(12).toString("hex")}`;
  const verify = (over: {
    secrets?: { current: string; previous?: string }; id?: string | undefined;
    timestamp?: string | undefined; signature?: string | undefined; body?: Uint8Array;
  } = {}) => {
    const id = "id" in over ? over.id : msgId();
    const timestamp = "timestamp" in over ? over.timestamp : String(nowS());
    const signed = over.body ?? body;
    const signature = "signature" in over ? over.signature : signResendWebhook(current, id ?? "", Number(timestamp), signed);
    return verifyResendWebhook({
      secrets: over.secrets ?? { current }, headers: { id, timestamp, signature }, body: signed, now: wClock.now(),
    });
  };

  it("verifies signatures, rotation, tolerance, headers and secret schema", () => {
    const [id, ts, old] = [msgId(), String(nowS()), sec()];
    expect(verify({ id })).toEqual({ ok: true, id, payload: event });
    const oldSig = signResendWebhook(old, id, Number(ts), body);
    expect(verify({ id, timestamp: ts, signature: oldSig, secrets: { current, previous: old } })).toMatchObject({ ok: true });
    expect(verify({ id, timestamp: ts, signature: oldSig, secrets: { current } })).toEqual({ ok: false, reason: "bad_signature" });

    const [valid, other] = [signResendWebhook(current, id, Number(ts), body), signResendWebhook(sec(), id, Number(ts), body)];
    const garbage = `v1,${randomBytes(32).toString("base64")}`;
    expect(verify({ id, timestamp: ts, signature: `${garbage} ${other} ${valid}` })).toMatchObject({ ok: true });
    for (const sig of [`${garbage} ${other}`, valid.replace(/^v1,/, "v2,"), valid.replace(/^v1,/, "")])
      expect(verify({ id, timestamp: ts, signature: sig })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyResendWebhook({
      secrets: { current }, headers: { id, timestamp: ts, signature: valid },
      body: Buffer.from(JSON.stringify({ ...event, type: "email.complained" })), now: wClock.now(),
    })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify({ id: msgId(), timestamp: ts, signature: valid })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verify({ id, timestamp: String(Number(ts) - 1), signature: valid })).toEqual({ ok: false, reason: "bad_signature" });

    const tol = RESEND_WEBHOOK_TOLERANCE_MS / 1000;
    expect([tol, verify({ timestamp: String(nowS() - tol - 1) }), verify({ timestamp: String(nowS() + tol + 1) }),
      verify({ timestamp: String(nowS() - tol) }).ok, verify({ timestamp: String(nowS() + tol) }).ok,
      verify({ timestamp: String(nowS() - tol - 1), signature: garbage }), verify({ body: Buffer.from("not json {") })]).toEqual([
      300, { ok: false, reason: "stale" }, { ok: false, reason: "stale" }, true, true,
      { ok: false, reason: "bad_signature" }, { ok: false, reason: "bad_json" },
    ]);
    for (const t of ["12a", "-5", "1.5"]) expect(verify({ timestamp: t })).toEqual({ ok: false, reason: "bad_timestamp" });
    for (const bad of [{ id: undefined }, { timestamp: undefined }, { signature: undefined },
      { id: "" }, { id: "msg.with.dots" }, { signature: `v1,${"a".repeat(5000)}` }])
      expect(verify(bad)).toEqual({ ok: false, reason: "missing_headers" });

    expect(resendWebhookSecretSchema.safeParse(sec()).success).toBe(true);
    expect(resendWebhookSecretSchema.safeParse(`whsec_${randomBytes(24).toString("base64")}`).success).toBe(true);
    for (const bad of [randomBytes(32).toString("base64"), `whsec_${randomBytes(16).toString("base64")}`,
      `whsec_${randomBytes(32).toString("hex")}!`, "whsec_", `whsec_${randomBytes(32).toString("base64")} `,
      `whsec_${randomBytes(160).toString("base64")}`, `wh_${randomBytes(32).toString("base64")}`, ""])
      expect(resendWebhookSecretSchema.safeParse(bad).success).toBe(false);
  });

  it("maps bounces/complaints/suppressions and parses tags/recipients", () => {
    const parse = (type: string, extra: Record<string, unknown> = {}) =>
      resendEmailEventSchema.parse({ type, data: { email_id: randomUUID(), to: "guest@haldenrowe.example", ...extra } });
    for (const [type, extra, exp] of [
      ["email.bounced", { bounce: { type: "Permanent" } }, { reason: "bounce" }],
      ["email.bounced", { bounce: { type: "permanent" } }, { reason: "bounce" }],
      ["email.bounced", { bounce: { type: "Transient" } }, { ignored: "bounce_not_permanent" }],
      ["email.bounced", { bounce: { type: "Undetermined" } }, { ignored: "bounce_not_permanent" }],
      ["email.bounced", { bounce: {} }, { reason: "bounce" }], ["email.bounced", {}, { reason: "bounce" }],
      ["email.complained", {}, { reason: "complaint" }], ["email.suppressed", {}, { reason: "bounce" }],
      ["email.delivered", {}, { ignored: "no_suppression" }], ["email.opened", {}, { ignored: "no_suppression" }],
    ] as const) expect(resendSuppressionReason(parse(type, extra))).toEqual(exp);
    const tid = randomUUID();
    expect(parse("email.bounced", { tags: { zs_tenant: tid } }).data)
      .toMatchObject({ tags: { zs_tenant: tid }, to: ["guest@haldenrowe.example"] });
    expect(parse("email.bounced", { tags: [{ name: "zs_tenant", value: tid }] }).data.tags).toEqual({ zs_tenant: tid });
    expect(resendEmailEventSchema.safeParse({ type: "email.bounced", data: { to: "x@y.example" } }).success).toBe(false);
  });
});
