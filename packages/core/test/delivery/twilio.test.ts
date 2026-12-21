// M5 Twilio SMS adapter & webhook verification (docs/requirements/twilio.md T-1..T-9). Fake numbers/hex only.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  classifyTwilioResponse, createTwilioProvider, formFields, parseTwilioEnv, parseTwilioForm, signTwilioRequest,
  TWILIO_BODY_MAX, TWILIO_DEFAULT_BASE_URL, TWILIO_DEFAULT_OUTCOME_WAIT_MS,
  twilioConfigSchema, twilioInboundSchema, twilioStatusCallbackSchema, twiml, verifyTwilioSignature,
  type DeliveryProvider, type ProviderSendRequest, type TwilioConfig,
} from "../../src/index.js";
import { TWILIO_MAX_OUTCOME_WAIT_MS } from "../../src/delivery/twilio.js";
import { checkCommonHttpFaults, fakeMessageSid, observeServer, openSignal, startFakeTwilio, type FakeTwilio } from "./fakes.js";
import { captureError, has } from "./helpers.js";

const hex = (bytes: number) => randomBytes(bytes).toString("hex"), accountSid = () => `AC${hex(16)}`;
const [ACCOUNT_SID, AUTH_TOKEN, API_KEY_SID] = [accountSid(), hex(16), `SK${hex(16)}`];
const API_KEY_SECRET = randomBytes(24).toString("base64url");
const [WEBHOOK, SENDER, GUEST] = ["https://api.haldenrowe.example", "+15555550100", "+15555550123"];
let server: FakeTwilio;
beforeAll(async () => {
  server = await startFakeTwilio({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, apiKey: { sid: API_KEY_SID, secret: API_KEY_SECRET } });
});
afterAll(async () => { await server?.close(); });

const req = (over: Partial<ProviderSendRequest> = {}): ProviderSendRequest => {
  const deliveryId = over.deliveryId ?? randomUUID();
  return { idempotencyKey: `zsd-${deliveryId}`, channel: "sms", to: GUEST, subject: null,
    text: "Halden & Rowe: your table is booked for 7pm. Reply STOP to opt out.", headers: {}, tenantId: randomUUID(), deliveryId, ...over };
};
type Fetch = (i: string, init: RequestInit) => Promise<Response>;
type FullDeps = Omit<Parameters<typeof createTwilioProvider>[0], "config">;
const prov = (over: Partial<TwilioConfig> = {}, deps: Partial<FullDeps> = {}): DeliveryProvider => createTwilioProvider({
  config: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK, baseUrl: server.url, ...over } as TwilioConfig,
  senderFor: async () => SENDER, findStatus: async () => null, ...deps,
});
const keyProv = (sid = ACCOUNT_SID): DeliveryProvider => createTwilioProvider({
  config: { accountSid: sid, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, webhookBaseUrl: WEBHOOK, baseUrl: server.url },
  senderFor: async () => SENDER, findStatus: async () => null,
});
const obs = <T>(work: () => Promise<T>) => observeServer(server, work);
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
const st = (status: "rejected" | "failed" | "uncertain" | "unknown", code: string) => ({ status, code: `twilio_${code}` });

describe("the request (T-1, T-3)", () => {
  it("posts form with Basic auth/API key, no idempotency header, UTF-8 up to 1600 chars, no dedupe", async () => {
    const [inits, lookups, sent, opts] = [[] as RequestInit[], [] as { tenantId: string; signal: AbortSignal }[], req(), openSignal()];
    const p = prov({ webhookBaseUrl: `${WEBHOOK}//`, baseUrl: `${server.url}/` }, {
      senderFor: async (tenantId, { signal }) => { lookups.push({ tenantId, signal }); return SENDER; },
      fetch: (i, init) => { inits.push(init); return fetch(i, init); },
    });
    const { result, received, delivered } = await obs(() => p.send(sent, opts)), got = received[0]!;
    expect([received.length, got.method, got.path, got.headers.authorization, got.headers["content-type"], got.headers.accept,
      got.headers["user-agent"], Object.keys(got.headers).filter((n) => /idempot/i.test(n)),
      got.fields, lookups, inits[0], result]).toEqual([
      1, "POST", `/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`, basic(ACCOUNT_SID, AUTH_TOKEN),
      "application/x-www-form-urlencoded", "application/json", "zs-business-delivery", [],
      [["To", GUEST], ["From", SENDER], ["Body", sent.text],
        ["StatusCallback", `${WEBHOOK}/webhooks/twilio/status/${sent.tenantId}/${sent.deliveryId}`]],
      [{ tenantId: sent.tenantId, signal: opts.signal }],
      has({ method: "POST", redirect: "manual", signal: opts.signal }),
      { status: "accepted", providerMessageId: delivered[0]!.sid },
    ]);
    const keyRes = await obs(() => keyProv().send(req(), openSignal()));
    const rep = await obs(async () => [await prov().send(sent, openSignal()), await prov().send(sent, openSignal())]);
    const [tricky, long] = ["Halden & Rowe: 50% off = great + café 🍷\nReply STOP to opt out.", "x".repeat(TWILIO_BODY_MAX)];
    const enc = await obs(async () => [await prov().send(req({ text: tricky }), openSignal()),
      await prov().send(req({ text: long }), openSignal())]);
    expect([keyRes.received[0]!.headers.authorization, keyRes.result.status, rep.received[1]!.raw, rep.delivered.length,
      rep.delivered[0]!.sid !== rep.delivered[1]!.sid, enc.result.map((r) => r.status), enc.delivered.map((d) => d.body),
      typeof prov().lookup, prov(), prov({ name: "twilio-us", outcomeWaitMs: 60_000 })]).toEqual([
      basic(API_KEY_SID, API_KEY_SECRET), "accepted", rep.received[0]!.raw, 2, true, ["accepted", "accepted"], [tricky, long], "function",
      has({ name: "twilio", dedupeWindowMs: 0, outcomeWaitMs: 86_400_000 }),
      has({ name: "twilio-us", dedupeWindowMs: 0, outcomeWaitMs: 60_000 }),
    ]);
  });
});

describe("classification and network faults (T-4)", () => {
  const [sid, mms] = [fakeMessageSid(), `MM${hex(16)}`];
  const fail = (status: number, code: number) => ({ code, message: "x", more_info: "https://errors.example.test/x", status });
  const mapSt = (kind: "rejected" | "failed" | "uncertain", items: readonly (readonly [number, number])[]) =>
    items.map(([s, c]): [number, unknown, unknown] => [s, fail(s, c), st(kind, `${s}_${c}`)]);
  const cases: [number, unknown, unknown][] = [
    [201, { sid, status: "queued" }, { status: "accepted", providerMessageId: sid }],
    [200, { sid: mms }, { status: "accepted", providerMessageId: mms }],
    ...[{}, { sid: `SM${sid.slice(2).toUpperCase()}` }, { sid: `SM${hex(15)}` }, { sid: `AC${hex(16)}` }, { sid: 42 }]
      .map((b): [number, unknown, unknown] => [201, b, st("uncertain", "unreadable_success")]),
    ...mapSt("rejected", [[400, 21211], [400, 21610], [400, 21614], [413, 21617], [422, 21606]]),
    ...mapSt("failed", [[401, 20003], [403, 20003], [404, 20404], [405, 20004], [429, 20429], [408, 20001], [409, 20409]]),
    ...mapSt("uncertain", [[500, 20500], [503, 20503]]),
    [502, "<html>Bad gateway</html>", st("uncertain", "502")],
  ];
  it.each(cases)("%i %j over HTTP", async (status, body, expected) => {
    server.queue(typeof body === "string" ? { respond: status, raw: body } : { respond: status, body });
    const { result, received, delivered } = await obs(() => prov().send(req(), openSignal()));
    expect([result, received.length, delivered.length]).toEqual([expected, 1, 0]);
  });

  it("handles redirects, numeric code parsing, fake refusals and network faults", async () => {
    server.queue({ respond: 302, headers: { location: `${server.url}/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json` } });
    expect((await obs(() => prov().send(req(), openSignal()))).result).toEqual(st("uncertain", "302"));
    for (const [s, b, kind, code] of [
      [400, { code: "21211" }, "rejected", "400_21211"], [400, { code: 1234567890 }, "rejected", "400_1234567890"],
      [400, { code: 12345678901 }, "rejected", "400"], [400, { code: "12345678901" }, "rejected", "400"],
      [429, { code: -1 }, "failed", "429"], [429, { code: 1.5 }, "failed", "429"], [429, { code: "20429; drop" }, "failed", "429"],
      [429, { code: "" }, "failed", "429"], [500, null, "uncertain", "500"], [500, [20500], "uncertain", "500"],
      [100, null, "uncertain", "100"], [304, null, "uncertain", "304"], [204, null, "uncertain", "unreadable_success"],
      [201, { sid: ` ${sid}` }, "uncertain", "unreadable_success"],
    ] as const) expect(classifyTwilioResponse(s, b)).toEqual(st(kind, code));

    server.optOut("+15555550142");
    expect([
      (await obs(() => prov().send(req({ to: "+15555550142" }), openSignal()))).result,
      (await obs(() => prov({ authToken: hex(16) }).send(req(), openSignal()))).result,
      (await obs(() => keyProv(accountSid()).send(req(), openSignal()))).result,
      await prov({ baseUrl: `${server.url}/v9` }).send(req(), openSignal()),
    ]).toEqual([st("rejected", "400_21610"), st("failed", "401_20003"), st("failed", "404_20404"), st("failed", "404_20404")]);

    await checkCommonHttpFaults({
      prefix: "twilio", server, makeProvider: (baseUrl) => prov(baseUrl ? { baseUrl } : {}), makeRequest: req,
      huge: { field: "sid", val: sid, errStatus: 400, errExpected: st("rejected", "400") },
    });
    const pre = new AbortController(); pre.abort();
    const preRes = await obs(() => prov().send(req(), { signal: pre.signal }));
    expect([preRes.result, preRes.received.length]).toEqual([st("failed", "timeout_before_send"), 0]);
    const sendErr = (e: unknown) => prov({}, { fetch: (async () => { throw e; }) as Fetch }).send(req(), openSignal());
    const causeErr = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code }) });
    for (const [err, exp] of [
      [causeErr("ENOTFOUND"), st("failed", "connect_enotfound")], [causeErr("EHOSTUNREACH"), st("failed", "connect_ehostunreach")],
      [causeErr("ECONNRESET"), st("uncertain", "network_econnreset")], [new Error("other"), st("uncertain", "network")],
    ] as const) expect(await sendErr(err)).toEqual(exp);
    server.queue("lose-reply"); const lost = await obs(() => prov().send(req(), openSignal()));
    expect([lost.result.status, lost.delivered.length, /^twilio_network/.test((lost.result as { code: string }).code)])
      .toEqual(["uncertain", 1, true]);
  });
});

describe("refusals, lookup, config and env (T-1, T-3, T-5, T-9)", () => {
  const groups: [string, Partial<ProviderSendRequest>[]][] = [
    ["channel_not_sms", [{ channel: "email", to: "guest@haldenrowe.example", subject: "Hi" }]],
    ["invalid_recipient", [{ to: "15555550123" }, { to: "555-0123" }, { to: "+05555550123" }, { to: "+1 555 555 0123" },
      { to: "+1555555012345678" }, { to: "+15555550123,+15555550124" }, { to: "+15555550123\n" }]],
    ["invalid_body", [{ text: "" }, { text: "x".repeat(TWILIO_BODY_MAX + 1) }, { text: `${"🍷".repeat(800)}x` }, { text: "H\u0000R" }]],
    ["invalid_id", [{ tenantId: "tenant-one" }, { tenantId: randomUUID().toUpperCase() }, { deliveryId: `${randomUUID()}/../x` }]],
  ];
  it.each(groups.flatMap(([code, list]) => list.map((over) => [code, over] as const)))(
    "refuses %s before lookup or HTTP", async (code, over) => {
      let lookups = 0;
      const p = prov({}, { senderFor: async () => { lookups += 1; return SENDER; } });
      const { result, received } = await obs(() => p.send(req(over), openSignal()));
      expect([result, received.length, lookups]).toEqual([st("rejected", code), 0, 0]);
    });

  it("handles invalid senders and safe status evidence lookups", async () => {
    for (const [senderFor, exp] of [
      [async () => null, st("rejected", "no_sender")], [async () => "5555550100", st("rejected", "invalid_sender")],
      [async () => "+1555\u00005550100", st("rejected", "invalid_sender")],
      [async () => 15555550100 as unknown as string, st("rejected", "invalid_sender")],
      [async () => { throw new Error("db down"); }, st("failed", "sender_lookup")],
    ] as const) {
      const { result, received } = await obs(() => prov({}, { senderFor }).send(req(), openSignal()));
      expect([result, received.length]).toEqual([exp, 0]);
    }
    const [sid, mms, tid, did, signal] = [fakeMessageSid(), `MM${hex(16)}`, randomUUID(), randomUUID(), openSignal().signal];
    const calls: unknown[] = [];
    const lk = (findStatus: FullDeps["findStatus"], k = `zsd-${did}`, tenantId = tid, deliveryId = did) =>
      prov({}, { findStatus }).lookup!(k, { signal, tenantId, deliveryId });
    expect([await lk(async (i, o) => { calls.push({ i, o }); return { messageSid: sid }; }), calls,
      await lk(async () => ({ messageSid: mms }))]).toEqual([
      { status: "accepted", providerMessageId: sid }, [{ i: { tenantId: tid, deliveryId: did }, o: { signal } }],
      { status: "accepted", providerMessageId: mms },
    ]);
    for (const [fn, exp] of [[async () => null, "no_status_evidence"], [async () => { throw new Error("db down"); }, "status_lookup"],
      [async () => ({ messageSid: "SMbad" }), "unreadable_status"],
      [async () => ({ messageSid: 7 as unknown as string }), "unreadable_status"]] as const)
      expect(await lk(fn)).toEqual(st("unknown", exp));
    let count = 0;
    const guard = prov({}, { findStatus: async () => { count += 1; return { messageSid: sid }; } });
    for (const [k, t, d, code] of [[`zsd-${randomUUID()}`, tid, did, "key_mismatch"], [did, tid, did, "key_mismatch"],
      ["zsd-x", tid, "x", "invalid_id"], [`zsd-${did}`, "t", did, "invalid_id"]] as const)
      expect(await guard.lookup!(k, { signal, tenantId: t, deliveryId: d })).toEqual(st("unknown", code));
    expect(count).toBe(0);
  });

  it("validates config and parseTwilioEnv while hiding every credential", () => {
    const wt = { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK };
    const wk = { accountSid: ACCOUNT_SID, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, webhookBaseUrl: WEBHOOK };
    const defs = { baseUrl: TWILIO_DEFAULT_BASE_URL, name: "twilio", outcomeWaitMs: TWILIO_DEFAULT_OUTCOME_WAIT_MS };
    const problem = (cfg: unknown) => captureError(() =>
      createTwilioProvider({ config: cfg as TwilioConfig, senderFor: async () => SENDER, findStatus: async () => null }));
    expect([twilioConfigSchema.parse(wt), twilioConfigSchema.parse(wk),
      twilioConfigSchema.parse({ ...wt, authToken: AUTH_TOKEN.toUpperCase() }).authToken, TWILIO_DEFAULT_BASE_URL,
      TWILIO_MAX_OUTCOME_WAIT_MS, twilioConfigSchema.parse({ ...wt, outcomeWaitMs: TWILIO_MAX_OUTCOME_WAIT_MS }).outcomeWaitMs])
      .toEqual([{ ...wt, ...defs }, { ...wk, ...defs }, AUTH_TOKEN.toUpperCase(),
        "https://api.twilio.com", 72 * 60 * 60 * 1000, TWILIO_MAX_OUTCOME_WAIT_MS]);
    for (const [patch, re] of [
      [{ apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET }, /not both/], [{ apiKeySid: API_KEY_SID }, /not both/],
      [{ authToken: undefined }, /give authToken or apiKeySid/], [{ accountSid: `AC${hex(15)}` }, /accountSid/],
      [{ accountSid: `SK${hex(16)}` }, /accountSid/], [{ accountSid: ACCOUNT_SID.toUpperCase() }, /accountSid/],
      [{ authToken: hex(15) }, /authToken/], [{ authToken: `${hex(15)}zz` }, /authToken/],
      [{ baseUrl: "http://api.twilio.example" }, /https/], [{ baseUrl: "https://u:p@api.twilio.example" }, /credentials/],
      [{ baseUrl: "bad" }, /must be a URL/], [{ webhookBaseUrl: "http://api.haldenrowe.example" }, /https/],
      [{ webhookBaseUrl: `${WEBHOOK}/?x=1` }, /query/], [{ webhookBaseUrl: `${WEBHOOK}/#frag` }, /query/],
      [{ webhookBaseUrl: undefined }, /webhookBaseUrl/], [{ outcomeWaitMs: TWILIO_MAX_OUTCOME_WAIT_MS + 1 }, /outcomeWaitMs/],
      [{ outcomeWaitMs: 0 }, /outcomeWaitMs/], [{ outcomeWaitMs: 1.5 }, /outcomeWaitMs/], [{ extra: true }, /extra/],
    ] as [Record<string, unknown>, RegExp][]) expect(problem({ ...wt, ...patch })).toMatch(re);
    for (const [patch, re] of [
      [{ apiKeySecret: undefined }, /apiKeySecret is required/], [{ apiKeySid: undefined }, /apiKeySid is required/],
      [{ apiKeySid: `AC${hex(16)}` }, /apiKeySid/], [{ apiKeySecret: "short" }, /apiKeySecret/],
      [{ apiKeySecret: `${hex(16)} x` }, /printable ASCII/], [{ apiKeySecret: "x".repeat(201) }, /apiKeySecret/],
    ] as [Record<string, unknown>, RegExp][]) expect(problem({ ...wk, ...patch })).toMatch(re);
    for (const url of ["http://127.0.0.1:9", "http://localhost:9", "https://api.twilio.example"])
      expect(() => twilioConfigSchema.parse({ ...wt, baseUrl: url })).not.toThrow();
    expect(() => twilioConfigSchema.parse({ ...wt, webhookBaseUrl: "http://127.0.0.1:8787/api" })).not.toThrow();

    const [tok, sec] = [hex(16), randomBytes(24).toString("base64url")];
    for (const cfg of [{ ...wt, authToken: tok, webhookBaseUrl: "ftp://x.example" }, { ...wt, authToken: `${tok}0` },
      { ...wt, authToken: tok, apiKeySid: API_KEY_SID, apiKeySecret: sec },
      { ...wk, apiKeySecret: `${sec} ` }, { ...wk, apiKeySecret: sec, accountSid: "AC123" }]) {
      const msg = problem(cfg);
      expect(msg).toMatch(/^Invalid Twilio config: /);
      for (const s of [tok, sec, API_KEY_SECRET]) expect(msg).not.toContain(s);
    }

    const base = { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL: WEBHOOK }, envTok = { ...base, TWILIO_AUTH_TOKEN: AUTH_TOKEN };
    const key = { TWILIO_API_KEY_SID: API_KEY_SID, TWILIO_API_KEY_SECRET: API_KEY_SECRET };
    const envErr = (env: Record<string, string | undefined>) => captureError(() => parseTwilioEnv(env));
    const pairMsg = "Invalid environment: TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET must be set together";
    for (const [env, exp] of [
      [{}, "Invalid environment: TWILIO_ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL"],
      [{ TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN }, "Invalid environment: TWILIO_WEBHOOK_BASE_URL"],
      [base, "Invalid environment: TWILIO_AUTH_TOKEN, or TWILIO_API_KEY_SID with TWILIO_API_KEY_SECRET"],
      [{ ...base, TWILIO_API_KEY_SID: API_KEY_SID }, pairMsg], [{ ...envTok, TWILIO_API_KEY_SECRET: API_KEY_SECRET }, pairMsg],
      [{ ...envTok, TWILIO_OUTCOME_WAIT_MS: "soon" }, "Invalid environment: TWILIO_OUTCOME_WAIT_MS"],
      [{ ...envTok, TWILIO_OUTCOME_WAIT_MS: "1.5" }, "Invalid environment: TWILIO_OUTCOME_WAIT_MS"],
    ] as const) expect(envErr(env)).toBe(exp);
    expect([parseTwilioEnv({ ...envTok, X: "1" }), parseTwilioEnv({ ...base, ...key }), parseTwilioEnv({ ...envTok, ...key }),
      parseTwilioEnv({ ...base, ...key, TWILIO_BASE_URL: "http://127.0.0.1:4010", TWILIO_OUTCOME_WAIT_MS: "3600000" }),
      createTwilioProvider({
        config: parseTwilioEnv({ ...base, ...key }), senderFor: async () => SENDER, findStatus: async () => null,
      }).name]).toEqual([wt, wk, wk, { ...wk, baseUrl: "http://127.0.0.1:4010", outcomeWaitMs: 3_600_000 }, "twilio"]);

    const [badTok, host, badSec] = [`${hex(15)}zz`, `sms-${hex(6)}.example`, `${randomBytes(12).toString("base64url")} space`];
    const t1 = envErr({ ...base, TWILIO_AUTH_TOKEN: badTok, TWILIO_BASE_URL: `http://${host}`, TWILIO_WEBHOOK_BASE_URL: `http://${host}` });
    for (const s of ["Invalid environment:", "TWILIO_AUTH_TOKEN", "TWILIO_BASE_URL", "TWILIO_WEBHOOK_BASE_URL"]) expect(t1).toContain(s);
    for (const s of [badTok, host]) expect(t1).not.toContain(s);
    const t2 = envErr({ ...base, TWILIO_API_KEY_SID: `SK${hex(15)}`, TWILIO_API_KEY_SECRET: badSec, TWILIO_ACCOUNT_SID: "AC-nope" });
    for (const s of ["TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_ACCOUNT_SID"]) expect(t2).toContain(s);
    for (const s of [badSec, "AC-nope"]) expect(t2).not.toContain(s);
    for (const v of [String(TWILIO_MAX_OUTCOME_WAIT_MS + 1), "0"])
      expect(envErr({ ...envTok, TWILIO_OUTCOME_WAIT_MS: v })).toMatch(/^Invalid environment: TWILIO_OUTCOME_WAIT_MS: /);
  });
});

describe("X-Twilio-Signature, form bodies, schemas and TwiML (T-6, T-8)", () => {
  const [TOKEN, PREVIOUS, SID, ACCOUNT] = [hex(16), hex(16), `SM${"0a".repeat(16)}`, `AC${"1b".repeat(16)}`];
  const URL = "https://api.example.test/webhooks/twilio/status/0d9c1c6e-4f0e-4c4e-9a36-1b7f43a1c0aa/7b2f6a1e-2d3c-4b5a-8c9d-0e1f2a3b4c5d";
  const params = () => new URLSearchParams({
    MessageStatus: "delivered", AccountSid: ACCOUNT, MessageSid: SID, To: GUEST, ErrorCode: "",
  });

  it("matches fixed HMAC-SHA1 vector, checks current/previous tokens, order independence and rejects tampering", () => {
    const [tokens, sig] = [{ current: TOKEN, previous: PREVIOUS }, signTwilioRequest(TOKEN, URL, params())];
    const verify = (s: string | undefined, u = URL, p = params(), t: { current: string; previous?: string } = tokens) =>
      verifyTwilioSignature({ tokens: t, url: u, params: p, signature: s });
    expect([signTwilioRequest("5f".repeat(16), URL, params()), verify(sig), verify(signTwilioRequest(PREVIOUS, URL, params())),
      verify(signTwilioRequest(hex(16), URL, params())),
      verify(signTwilioRequest(PREVIOUS, URL, params()), URL, params(), { current: TOKEN }),
      signTwilioRequest(TOKEN, URL, new URLSearchParams([...params().entries()].reverse())),
      signTwilioRequest(TOKEN, URL, new URLSearchParams([["Media", "b"], ["Media", "a"]]))])
      .toEqual(["Ica+Msi1Jx/B8DAao+AU/kwRYkI=", true, true, false, false, sig,
        signTwilioRequest(TOKEN, URL, new URLSearchParams([["Media", "a"], ["Media", "b"]]))]);
    const changed = params(); changed.set("To", "+15555550999");
    const added = params(); added.append("Extra", "1");
    const removed = params(); removed.delete("ErrorCode");
    for (const [s, u, p] of [
      [sig, URL.replace("api.example.test", "evil.example"), params()], [sig, URL, changed], [sig, URL, added], [sig, URL, removed],
      ...[undefined, "", "not base64!", "A".repeat(300), sig.slice(0, -4)].map((b) => [b, URL, params()] as const),
    ] as [string | undefined, string, URLSearchParams][]) expect(verify(s, u, p, { current: TOKEN })).toBe(false);
  });

  it("parses UTF-8 forms, keeps first duplicate, validates status/inbound schemas and escapes TwiML", () => {
    const parsed = parseTwilioForm(new TextEncoder().encode("Body=Caf%C3%A9+STOP&From=%2B15555550123")), base = formFields(params());
    expect([parsed && formFields(parsed), parseTwilioForm(new Uint8Array([0x42, 0x3d, 0xff, 0xfe])),
      formFields(new URLSearchParams("To=%2B1&To=%2B2")), twilioStatusCallbackSchema.parse(base),
      twilioStatusCallbackSchema.parse({ ...base, MessageStatus: "Undelivered", ErrorCode: "30007" }),
      twilioInboundSchema.parse({ AccountSid: ACCOUNT, MessageSid: SID, From: GUEST, To: SENDER }),
      twilioInboundSchema.safeParse({ AccountSid: ACCOUNT, MessageSid: SID, From: "+1", To: "+1", Body: "x".repeat(1601) }).success,
      twiml(null), twiml('Halden & Rowe: <STOP> "now" \'ok\'')]).toEqual([
      { Body: "Café STOP", From: GUEST }, null, { To: "+1" },
      { AccountSid: ACCOUNT, MessageSid: SID, MessageStatus: "delivered", ErrorCode: null, To: GUEST },
      has({ MessageStatus: "undelivered", ErrorCode: "30007" }), has({ Body: "" }), false,
      '<?xml version="1.0" encoding="UTF-8"?><Response/>',
      '<?xml version="1.0" encoding="UTF-8"?>'
        + '<Response><Message>Halden &amp; Rowe: &lt;STOP&gt; &quot;now&quot; &apos;ok&apos;</Message></Response>',
    ]);
    for (const bad of [{ MessageSid: "SMshort" }, { MessageSid: `AC${"0a".repeat(16)}` }, { AccountSid: "AC1" },
      { MessageStatus: "sent; drop" }, { ErrorCode: "30007x" }])
      expect(twilioStatusCallbackSchema.safeParse({ ...base, ...bad }).success).toBe(false);
  });
});
