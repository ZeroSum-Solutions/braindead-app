// M5 Resend adapter and webhook verification (docs/requirements/resend.md R-1..R-8).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyResendResponse, createResendProvider, parseResendEnv, RESEND_DEDUPE_WINDOW_MS,
  RESEND_WEBHOOK_TOLERANCE_MS, resendConfigSchema, resendEmailEventSchema, resendSuppressionReason,
  resendWebhookSecretSchema, signResendWebhook, verifyResendWebhook,
  type DeliveryProvider, type ProviderSendRequest, type ResendConfig,
} from "../../src/index.js";
import { checkCommonHttpFaults, gate, observeServer, openSignal, startFakeResend, type FakeResend } from "./fakes.js";
import { captureError, has, manualClock } from "./helpers.js";

const apiKey = () => `re_test_${randomBytes(16).toString("hex")}`;
const [API_KEY, FROM] = [apiKey(), "Halden & Rowe <bookings@haldenrowe.example>"];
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
const prov = (over: Partial<ResendConfig> = {}, f?: (i: string, init: RequestInit) => Promise<Response>): DeliveryProvider =>
  createResendProvider({ config: { apiKey: API_KEY, from: FROM, baseUrl: server.url, ...over }, ...(f ? { fetch: f } : {}) });
const obs = <T>(work: () => Promise<T>) => observeServer(server, work);
const st = (status: "rejected" | "failed" | "uncertain", code: string) => ({ status, code: `resend_${code}` });

describe("request and idempotency (R-2, R-4, R-5)", () => {
  it("posts JSON email with fixed field order, headers, tags and redirect:manual", async () => {
    const [inits, sent] = [[] as RequestInit[], req()];
    const p = prov({ replyTo: "front-desk@haldenrowe.example", baseUrl: `${server.url}/` }, (i, init) => {
      inits.push(init); return fetch(i, init);
    });
    const { result, received, delivered } = await obs(() => p.send(sent, openSignal())), got = received[0]!;
    expect([received.length, got.method, got.path, got.headers.authorization, got.headers["idempotency-key"],
      got.headers["content-type"], got.headers["user-agent"], Object.keys(got.body as object), inits[0],
      inits[0]!.signal instanceof AbortSignal, result, got.body]).toEqual([
      1, "POST", "/emails", `Bearer ${API_KEY}`, sent.idempotencyKey, "application/json", "zs-business-delivery",
      ["from", "to", "subject", "text", "headers", "reply_to", "tags"], has({ method: "POST", redirect: "manual" }),
      true, { status: "accepted", providerMessageId: delivered[0]!.id },
      { from: FROM, to: [sent.to], subject: sent.subject, text: sent.text, headers: sent.headers,
        reply_to: "front-desk@haldenrowe.example",
        tags: [{ name: "zs_tenant", value: sent.tenantId }, { name: "zs_delivery", value: sent.deliveryId }] },
    ]);
    const bare = req();
    const r2 = await obs(async () => [await prov().send(bare, openSignal()), await prov().send(bare, openSignal())]);
    expect([r2.received[0]!.body, r2.received[1]!.raw, r2.delivered.length, r2.result, prov(),
      prov({ name: "resend-eu", dedupeWindowMs: 60_000 }), prov().lookup]).toEqual([
      expect.not.objectContaining({ reply_to: expect.anything() }), r2.received[0]!.raw, 1,
      Array(2).fill({ status: "accepted", providerMessageId: r2.delivered[0]!.id }),
      has({ name: "resend", dedupeWindowMs: 86_400_000 }), has({ name: "resend-eu", dedupeWindowMs: 60_000 }), undefined,
    ]);
  });

  it("replays inside 24h, resets after, and returns uncertain on 409 conflicts", async () => {
    const [p, sent] = [prov(), req()];
    const first = await p.send(sent, openSignal());
    clock.advance(RESEND_DEDUPE_WINDOW_MS - 1);
    const repeat = await obs(() => p.send(sent, openSignal()));
    expect([repeat.result, repeat.delivered.length]).toEqual([first, 0]);
    clock.advance(2);
    const late = await obs(() => p.send(sent, openSignal()));
    expect([late.delivered.length, late.result]).toEqual([1, expect.not.objectContaining(first)]);

    const k = req(); await p.send(k, openSignal());
    const diff = await obs(() => p.send({ ...k, text: "Different text" }, openSignal()));
    const conflict = st("uncertain", "409_invalid_idempotent_request");
    expect([diff.result, diff.delivered.length, await prov({ from: "Other <other@haldenrowe.example>" }).send(k, openSignal())])
      .toEqual([conflict, 0, conflict]);

    const [conc, g, before] = [req(), gate(), server.delivered.length];
    server.queue({ hold: g.wait, reached: g.reached });
    const p1 = p.send(conc, openSignal()); await g.arrived;
    expect([await p.send(conc, openSignal()), server.delivered.length])
      .toEqual([st("uncertain", "409_concurrent_idempotent_requests"), before]);
    g.release(); const accepted = await p1;
    expect([server.delivered.length, await p.send(conc, openSignal())]).toEqual([before + 1, accepted]);
  });
});

describe("classification and network faults (R-3)", () => {
  const id = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c";
  const mapSt = (status: "rejected" | "failed" | "uncertain", items: readonly (readonly [number, string])[]) =>
    items.map(([s, n]): [number, unknown, unknown] => [s, { statusCode: s, name: n, message: "x" }, st(status, `${s}_${n}`)]);
  const httpCases: [number, unknown, unknown][] = [
    [200, { id }, { status: "accepted", providerMessageId: id }],
    [201, { id: "created-id" }, { status: "accepted", providerMessageId: "created-id" }],
    ...[{}, { id: "" }, { id: "has space" }, { id: 42 }]
      .map((b): [number, unknown, unknown] => [200, b, st("uncertain", "unreadable_success")]),
    ...mapSt("rejected", [[400, "validation_error"], [413, "payload_too_large"], [422, "validation_error"]]),
    ...mapSt("failed", [[401, "missing_api_key"], [403, "invalid_api_key"], [404, "not_found"],
      [429, "rate_limit_exceeded"], [429, "daily_quota_exceeded"]]),
    ...mapSt("uncertain", [[408, "request_timeout"], [409, "invalid_idempotent_request"],
      [409, "concurrent_idempotent_requests"], [500, "internal_server_error"], [503, "service_unavailable"]]),
    [502, "<html>Bad gateway</html>", st("uncertain", "502")],
  ];
  it.each(httpCases)("%i %j over HTTP", async (status, body, expected) => {
    server.queue(typeof body === "string" ? { respond: status, raw: body } : { respond: status, body });
    const { result, received, delivered } = await obs(() => prov().send(req(), openSignal()));
    expect([result, received.length, delivered.length]).toEqual([expected, 1, 0]);
  });

  it("handles redirects, auth/path errors, error name cleaning and network faults", async () => {
    server.queue({ respond: 302, headers: { location: `${server.url}/emails` } });
    expect([
      (await obs(() => prov().send(req(), openSignal()))).result,
      (await obs(() => prov({ apiKey: apiKey() }).send(req(), openSignal()))).result,
      await prov({ baseUrl: `${server.url}/v9` }).send(req(), openSignal()),
    ]).toEqual([st("uncertain", "302"), st("failed", "403_invalid_api_key"), st("failed", "404_not_found")]);
    for (const [s, b, kind, code] of [
      [429, { name: "Rate-Limit Exceeded!" }, "failed", "429_ratelimitexceeded"], [429, { name: "!!!" }, "failed", "429"],
      [422, { name: 7 }, "rejected", "422"], [500, null, "uncertain", "500"], [100, null, "uncertain", "100"],
      [422, { name: "x".repeat(100) }, "rejected", `422_${"x".repeat(60)}`],
      [200, { id: "x".repeat(501) }, "uncertain", "unreadable_success"],
    ] as const) expect(classifyResendResponse(s, b)).toEqual(st(kind, code));

    await checkCommonHttpFaults({
      prefix: "resend", server, makeProvider: (baseUrl) => prov(baseUrl ? { baseUrl } : {}), makeRequest: req,
      huge: { field: "id", val: "at-limit", errStatus: 422, errExpected: st("rejected", "422") },
    });
    const [p, lostReq] = [prov(), req()]; server.queue("lose-reply");
    const lost = await obs(() => p.send(lostReq, openSignal()));
    expect([lost.result.status, lost.delivered.length, /^resend_network/.test((lost.result as { code: string }).code),
      await p.send(lostReq, openSignal())])
      .toEqual(["uncertain", 1, true, { status: "accepted", providerMessageId: lost.delivered[0]!.id }]);
  });
});

describe("refusals, config and env (R-1, R-4, R-6)", () => {
  const unsubOnly = { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }, h = req().headers;
  const groups: [string, Partial<ProviderSendRequest>[]][] = [
    ["channel_not_email", [{ channel: "sms", subject: null, headers: {} }]],
    ["invalid_subject", [{ subject: null }, { subject: "" }, { subject: "Hi\r\nBcc: x@example.test" }]],
    ["unsubscribe_missing", [{ headers: unsubOnly },
      { headers: { ...unsubOnly, "List-Unsubscribe": "<http://api.example.test/u/x>" } },
      { headers: { ...unsubOnly, "List-Unsubscribe": "<mailto:stop@haldenrowe.example>" } },
      { headers: { "List-Unsubscribe": UNSUB } }, { headers: { "List-Unsubscribe": UNSUB, "List-Unsubscribe-Post": "OneClick" } }]],
    ["invalid_header", [{ headers: { ...h, "X-Note": "a\r\nBcc: x@example.test" } }, { headers: { ...h, "X-Note": "a\nb" } },
      { headers: { ...h, Bcc: "x@example.test" } }, { headers: { ...h, "reply-to": "x@example.test" } },
      { headers: { ...h, "X Bad": "1" } }, { headers: { ...h, "X-Long": "x".repeat(2001) } }]],
    ["invalid_idempotency_key", [{ idempotencyKey: "" }, { idempotencyKey: "zsd- 1" }, { idempotencyKey: "k".repeat(257) }]],
    ["invalid_recipient", [{ to: "a@haldenrowe.example, b@haldenrowe.example" }, { to: "guest" },
      { to: "Guest <guest@haldenrowe.example>" }]],
    ["invalid_tag", [{ tenantId: "tenant.one" }]],
  ];
  it.each(groups.flatMap(([code, list]) => list.map((over) => [code, over] as const)))(
    "refuses %s before HTTP", async (code, over) => {
      const { result, received } = await obs(() => prov().send(req(over), openSignal()));
      expect([result, received.length]).toEqual([st("rejected", code), 0]);
    });

  it("accepts 256-char key + extra headers, validates config/env and hides secrets", async () => {
    const sent = req({ idempotencyKey: "k".repeat(256), headers: { ...h, "X-Entity-Ref-ID": "abc" } });
    const ok = await obs(() => prov().send(sent, openSignal()));
    expect([ok.result.status, (ok.received[0]!.body as { headers: unknown }).headers]).toEqual(["accepted", sent.headers]);
    const base = { apiKey: API_KEY, from: FROM };
    const problem = (cfg: unknown) => captureError(() => createResendProvider({ config: cfg as ResendConfig }));
    expect(resendConfigSchema.parse(base))
      .toEqual({ ...base, baseUrl: "https://api.resend.com", name: "resend", dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS });
    for (const [patch, re] of [
      [{ baseUrl: "http://api.resend.example" }, /https/], [{ baseUrl: "ftp://api.resend.example" }, /https/],
      [{ baseUrl: "https://u:p@api.resend.example" }, /credentials/], [{ baseUrl: "not a url" }, /must be a URL/],
      [{ dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS + 1 }, /dedupeWindowMs/], [{ dedupeWindowMs: 0 }, /dedupeWindowMs/],
      [{ from: "H <a@b.example>\nBcc: x@e.test" }, /from/], [{ from: "Halden & Rowe" }, /address/],
      [{ replyTo: "a@b.example\r\n" }, /replyTo/], [{ extra: true }, /extra/],
    ] as [Record<string, unknown>, RegExp][]) expect(problem({ ...base, ...patch })).toMatch(re);
    for (const url of ["http://127.0.0.1:9", "http://localhost:9", "https://api.resend.example"])
      expect(() => createResendProvider({ config: { ...base, baseUrl: url } })).not.toThrow();
    expect(createResendProvider({ config: { ...base, dedupeWindowMs: RESEND_DEDUPE_WINDOW_MS } }).dedupeWindowMs)
      .toBe(RESEND_DEDUPE_WINDOW_MS);

    const key = apiKey();
    for (const cfg of [{ apiKey: key, from: "no address" }, { apiKey: `${key} x`, from: FROM }, { apiKey: `${key}\n`, from: FROM },
      { apiKey: key, from: FROM, baseUrl: `http://${key}.example` }, { apiKey: key.slice(0, 5), from: FROM }]) {
      const msg = problem(cfg);
      expect([msg, msg.includes(cfg.apiKey.trim()), msg.includes(key.slice(8, 20))])
        .toEqual([expect.stringMatching(/^Invalid Resend config: /), false, false]);
    }
    expect(() => parseResendEnv({})).toThrow("Invalid environment: RESEND_API_KEY, RESEND_FROM");
    expect(() => parseResendEnv({ RESEND_API_KEY: key })).toThrow("Invalid environment: RESEND_FROM");
    expect([parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: FROM, X: "1" }),
      parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: FROM, RESEND_REPLY_TO: "d@haldenrowe.example",
        RESEND_BASE_URL: "http://127.0.0.1:4010" })]).toEqual([
      { apiKey: key, from: FROM },
      { apiKey: key, from: FROM, replyTo: "d@haldenrowe.example", baseUrl: "http://127.0.0.1:4010" },
    ]);
    const host = `mail-${randomBytes(6).toString("hex")}.example`;
    const msg = captureError(() => parseResendEnv({ RESEND_API_KEY: key, RESEND_FROM: "bad-val", RESEND_BASE_URL: `http://${host}` }));
    expect(msg).toMatch(/^Invalid environment: .*RESEND_FROM.*RESEND_BASE_URL/);
    for (const s of [key, "bad-val", host]) expect(msg).not.toContain(s);
    const short = captureError(() => parseResendEnv({ RESEND_API_KEY: "re_x", RESEND_FROM: FROM }));
    expect([/RESEND_API_KEY/.test(short), short.includes("re_x")]).toEqual([true, false]);
  });
});

describe("webhook verification and suppression events (R-7, R-8)", () => {
  const sec = () => `whsec_${randomBytes(32).toString("base64")}`, msgId = () => `msg_${randomBytes(12).toString("hex")}`;
  const [current, wClock] = [sec(), manualClock()], nowS = () => Math.floor(wClock.now().getTime() / 1000);
  const event = {
    type: "email.bounced", data: { email_id: randomUUID(), to: ["guest@haldenrowe.example"], bounce: { type: "Permanent" } },
  };
  const body = Buffer.from(JSON.stringify(event)), badV = (reason: string) => ({ ok: false, reason });
  type VIn = { secrets?: { current: string; previous?: string }; id?: string | undefined;
    timestamp?: string | undefined; signature?: string | undefined; body?: Uint8Array };
  const verify = (over: VIn = {}) => {
    const id = "id" in over ? over.id : msgId(), timestamp = "timestamp" in over ? over.timestamp : String(nowS());
    const signed = over.body ?? body;
    const signature = "signature" in over ? over.signature : signResendWebhook(current, id ?? "", Number(timestamp), signed);
    return verifyResendWebhook({
      secrets: over.secrets ?? { current }, headers: { id, timestamp, signature }, body: signed, now: wClock.now(),
    });
  };

  it("verifies signatures, rotation, tolerance, headers and secret schema", () => {
    const [id, ts, old] = [msgId(), String(nowS()), sec()];
    const [valid, other, oldSig] = [current, sec(), old].map((k) => signResendWebhook(k, id, Number(ts), body)) as [string, string, string];
    const garbage = `v1,${randomBytes(32).toString("base64")}`, tol = RESEND_WEBHOOK_TOLERANCE_MS / 1000;
    expect([verify({ id }), verify({ id, timestamp: ts, signature: oldSig, secrets: { current, previous: old } }).ok,
      verify({ id, timestamp: ts, signature: oldSig, secrets: { current } }),
      verify({ id, timestamp: ts, signature: `${garbage} ${other} ${valid}` }).ok,
      tol, verify({ timestamp: String(nowS() - tol - 1) }), verify({ timestamp: String(nowS() + tol + 1) }),
      verify({ timestamp: String(nowS() - tol) }).ok, verify({ timestamp: String(nowS() + tol) }).ok,
      verify({ timestamp: String(nowS() - tol - 1), signature: garbage }), verify({ body: Buffer.from("not json {") })]).toEqual([
      { ok: true, id, payload: event }, true, badV("bad_signature"), true,
      300, badV("stale"), badV("stale"), true, true, badV("bad_signature"), badV("bad_json"),
    ]);
    for (const bad of [{ signature: `${garbage} ${other}` }, { signature: valid.replace(/^v1,/, "v2,") },
      { signature: valid.replace(/^v1,/, "") }, { id: msgId(), signature: valid }, { timestamp: String(Number(ts) - 1), signature: valid },
      { signature: valid, body: Buffer.from(JSON.stringify({ ...event, type: "email.complained" })) }])
      expect(verify({ id, timestamp: ts, ...bad })).toEqual(badV("bad_signature"));
    for (const t of ["12a", "-5", "1.5"]) expect(verify({ timestamp: t })).toEqual(badV("bad_timestamp"));
    for (const bad of [{ id: undefined }, { timestamp: undefined }, { signature: undefined },
      { id: "" }, { id: "msg.with.dots" }, { signature: `v1,${"a".repeat(5000)}` }])
      expect(verify(bad)).toEqual(badV("missing_headers"));

    expect([resendWebhookSecretSchema.safeParse(sec()).success,
      resendWebhookSecretSchema.safeParse(`whsec_${randomBytes(24).toString("base64")}`).success]).toEqual([true, true]);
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
    expect([parse("email.bounced", { tags: { zs_tenant: tid } }).data,
      parse("email.bounced", { tags: [{ name: "zs_tenant", value: tid }] }).data.tags,
      resendEmailEventSchema.safeParse({ type: "email.bounced", data: { to: "x@y.example" } }).success]).toEqual([
      has({ tags: { zs_tenant: tid }, to: ["guest@haldenrowe.example"] }), { zs_tenant: tid }, false,
    ]);
  });
});
