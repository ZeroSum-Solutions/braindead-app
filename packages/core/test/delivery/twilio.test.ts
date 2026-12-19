// M5 Twilio SMS adapter (docs/requirements/twilio.md T-1..T-5, T-9). Fake numbers/hex only.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeliveryProvider, ProviderSendRequest } from "../../src/delivery/provider.js";
import {
  classifyTwilioResponse, createTwilioProvider, parseTwilioEnv, TWILIO_BODY_MAX, TWILIO_DEFAULT_BASE_URL,
  TWILIO_DEFAULT_OUTCOME_WAIT_MS, TWILIO_MAX_OUTCOME_WAIT_MS, twilioConfigSchema, type TwilioConfig,
} from "../../src/delivery/twilio.js";
import { checkCommonHttpFaults, fakeMessageSid, observeServer, startFakeTwilio, type FakeTwilio } from "./fakes.js";
import { captureError } from "./helpers.js";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const accountSid = () => `AC${hex(16)}`;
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
  return {
    idempotencyKey: `zsd-${deliveryId}`, channel: "sms", to: GUEST, subject: null,
    text: "Halden & Rowe: your table is booked for 7pm. Reply STOP to opt out.",
    headers: {}, tenantId: randomUUID(), deliveryId, ...over,
  };
};
const open = () => ({ signal: new AbortController().signal });
type Fetch = (i: string, init: RequestInit) => Promise<Response>;
type Deps = Partial<Omit<Parameters<typeof createTwilioProvider>[0], "config">>;
const prov = (over: Partial<TwilioConfig> = {}, deps: Deps = {}): DeliveryProvider => createTwilioProvider({
  config: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK, baseUrl: server.url, ...over } as TwilioConfig,
  senderFor: async () => SENDER, findStatus: async () => null, ...deps,
});
const keyProv = (sid = ACCOUNT_SID): DeliveryProvider => createTwilioProvider({
  config: { accountSid: sid, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, webhookBaseUrl: WEBHOOK, baseUrl: server.url },
  senderFor: async () => SENDER, findStatus: async () => null,
});
const obs = <T>(work: () => Promise<T>) => observeServer(server, work);
const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

describe("the request (T-1, T-3)", () => {
  it("posts form with Basic auth/API key, no idempotency header, UTF-8 up to 1600 chars, no dedupe", async () => {
    const [inits, lookups, sent, opts] = [[] as RequestInit[], [] as { tenantId: string; signal: AbortSignal }[], req(), open()];
    const p = prov({ webhookBaseUrl: `${WEBHOOK}//`, baseUrl: `${server.url}/` }, {
      senderFor: async (tenantId, { signal }) => { lookups.push({ tenantId, signal }); return SENDER; },
      fetch: (i, init) => { inits.push(init); return fetch(i, init); },
    });
    const { result, received, delivered } = await obs(() => p.send(sent, opts));
    const got = received[0]!;
    expect([received.length, got.method, got.path, got.headers.authorization, got.headers["content-type"],
      got.headers.accept, got.headers["user-agent"]]).toEqual([
      1, "POST", `/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json`, basic(ACCOUNT_SID, AUTH_TOKEN),
      "application/x-www-form-urlencoded", "application/json", "zs-business-delivery",
    ]);
    expect(Object.keys(got.headers).filter((n) => /idempot/i.test(n))).toEqual([]);
    expect(got.fields).toEqual([["To", GUEST], ["From", SENDER], ["Body", sent.text],
      ["StatusCallback", `${WEBHOOK}/webhooks/twilio/status/${sent.tenantId}/${sent.deliveryId}`]]);
    expect(lookups).toEqual([{ tenantId: sent.tenantId, signal: opts.signal }]);
    expect(inits[0]).toMatchObject({ method: "POST", redirect: "manual", signal: opts.signal });
    expect(result).toEqual({ status: "accepted", providerMessageId: delivered[0]!.sid });

    const keyRes = await obs(() => keyProv().send(req(), open()));
    expect([keyRes.received[0]!.headers.authorization, keyRes.result.status]).toEqual([basic(API_KEY_SID, API_KEY_SECRET), "accepted"]);
    const rep = await obs(async () => [await prov().send(sent, open()), await prov().send(sent, open())]);
    expect([rep.received[1]!.raw, rep.delivered.length]).toEqual([rep.received[0]!.raw, 2]);
    expect(rep.delivered[0]!.sid).not.toBe(rep.delivered[1]!.sid);

    const [tricky, long] = ["Halden & Rowe: 50% off = great + café 🍷\nReply STOP to opt out.", "x".repeat(TWILIO_BODY_MAX)];
    const enc = await obs(async () => [await prov().send(req({ text: tricky }), open()), await prov().send(req({ text: long }), open())]);
    expect([enc.result.map((r) => r.status), enc.delivered.map((d) => d.body), typeof prov().lookup])
      .toEqual([["accepted", "accepted"], [tricky, long], "function"]);
    expect([prov(), prov({ name: "twilio-us", outcomeWaitMs: 60_000 })]).toEqual([
      expect.objectContaining({ name: "twilio", dedupeWindowMs: 0, outcomeWaitMs: 86_400_000 }),
      expect.objectContaining({ name: "twilio-us", dedupeWindowMs: 0, outcomeWaitMs: 60_000 }),
    ]);
  });
});

describe("classification and network faults (T-4)", () => {
  const [sid, mms] = [fakeMessageSid(), `MM${hex(16)}`];
  const fail = (status: number, code: number) => ({ code, message: "x", more_info: "https://errors.example.test/x", status });
  const cases: [number, unknown, unknown][] = [
    [201, { sid, status: "queued" }, { status: "accepted", providerMessageId: sid }],
    [200, { sid: mms }, { status: "accepted", providerMessageId: mms }],
    ...[{}, { sid: `SM${sid.slice(2).toUpperCase()}` }, { sid: `SM${hex(15)}` }, { sid: `AC${hex(16)}` }, { sid: 42 }]
      .map((b): [number, unknown, unknown] => [201, b, { status: "uncertain", code: "twilio_unreadable_success" }]),
    ...([[400, 21211], [400, 21610], [400, 21614], [413, 21617], [422, 21606]] as const)
      .map(([s, c]): [number, unknown, unknown] => [s, fail(s, c), { status: "rejected", code: `twilio_${s}_${c}` }]),
    ...([[401, 20003], [403, 20003], [404, 20404], [405, 20004], [429, 20429], [408, 20001], [409, 20409]] as const)
      .map(([s, c]): [number, unknown, unknown] => [s, fail(s, c), { status: "failed", code: `twilio_${s}_${c}` }]),
    [500, fail(500, 20500), { status: "uncertain", code: "twilio_500_20500" }],
    [502, "<html>Bad gateway</html>", { status: "uncertain", code: "twilio_502" }],
    [503, fail(503, 20503), { status: "uncertain", code: "twilio_503_20503" }],
  ];
  it.each(cases)("%i %j over HTTP", async (status, body, expected) => {
    server.queue(typeof body === "string" ? { respond: status, raw: body } : { respond: status, body });
    const { result, received, delivered } = await obs(() => prov().send(req(), open()));
    expect([result, received.length, delivered.length]).toEqual([expected, 1, 0]);
  });

  it("handles redirects, numeric code parsing, fake refusals and network faults", async () => {
    server.queue({ respond: 302, headers: { location: `${server.url}/2010-04-01/Accounts/${ACCOUNT_SID}/Messages.json` } });
    expect((await obs(() => prov().send(req(), open()))).result).toEqual({ status: "uncertain", code: "twilio_302" });
    for (const [s, b, exp] of [
      [400, { code: "21211" }, { status: "rejected", code: "twilio_400_21211" }],
      [400, { code: 1234567890 }, { status: "rejected", code: "twilio_400_1234567890" }],
      [400, { code: 12345678901 }, { status: "rejected", code: "twilio_400" }],
      [400, { code: "12345678901" }, { status: "rejected", code: "twilio_400" }],
      [429, { code: -1 }, { status: "failed", code: "twilio_429" }], [429, { code: 1.5 }, { status: "failed", code: "twilio_429" }],
      [429, { code: "20429; drop" }, { status: "failed", code: "twilio_429" }],
      [429, { code: "" }, { status: "failed", code: "twilio_429" }],
      [500, null, { status: "uncertain", code: "twilio_500" }], [500, [20500], { status: "uncertain", code: "twilio_500" }],
      [100, null, { status: "uncertain", code: "twilio_100" }], [304, null, { status: "uncertain", code: "twilio_304" }],
      [204, null, { status: "uncertain", code: "twilio_unreadable_success" }],
      [201, { sid: ` ${sid}` }, { status: "uncertain", code: "twilio_unreadable_success" }],
    ] as const) expect(classifyTwilioResponse(s, b)).toEqual(exp);

    server.optOut("+15555550142");
    expect([
      (await obs(() => prov().send(req({ to: "+15555550142" }), open()))).result,
      (await obs(() => prov({ authToken: hex(16) }).send(req(), open()))).result,
      (await obs(() => keyProv(accountSid()).send(req(), open()))).result,
      await prov({ baseUrl: `${server.url}/v9` }).send(req(), open()),
    ]).toEqual([
      { status: "rejected", code: "twilio_400_21610" }, { status: "failed", code: "twilio_401_20003" },
      { status: "failed", code: "twilio_404_20404" }, { status: "failed", code: "twilio_404_20404" },
    ]);

    await checkCommonHttpFaults({
      prefix: "twilio", server, makeProvider: (baseUrl) => prov(baseUrl ? { baseUrl } : {}), makeRequest: req,
      huge: { field: "sid", val: sid, errStatus: 400, errExpected: { status: "rejected", code: "twilio_400" } },
    });
    const pre = new AbortController(); pre.abort();
    const preRes = await obs(() => prov().send(req(), { signal: pre.signal }));
    expect([preRes.result, preRes.received.length]).toEqual([{ status: "failed", code: "twilio_timeout_before_send" }, 0]);
    const withCode = (code: string) => Object.assign(new Error("x"), { code });
    const sendErr = (e: unknown) => prov({}, { fetch: (async () => { throw e; }) as Fetch }).send(req(), open());
    for (const [err, exp] of [
      [new TypeError("fetch failed", { cause: withCode("ENOTFOUND") }), { status: "failed", code: "twilio_connect_enotfound" }],
      [new TypeError("fetch failed", { cause: withCode("EHOSTUNREACH") }), { status: "failed", code: "twilio_connect_ehostunreach" }],
      [new TypeError("fetch failed", { cause: withCode("ECONNRESET") }), { status: "uncertain", code: "twilio_network_econnreset" }],
      [new Error("other"), { status: "uncertain", code: "twilio_network" }],
    ] as const) expect(await sendErr(err)).toEqual(exp);
    server.queue("lose-reply");
    const lost = await obs(() => prov().send(req(), open()));
    expect([lost.result.status, lost.delivered.length]).toEqual(["uncertain", 1]);
    expect((lost.result as { code: string }).code).toMatch(/^twilio_network/);
  });
});

describe("refusals, lookup, config and env (T-1, T-3, T-5, T-9)", () => {
  it.each([
    ["email", { channel: "email", to: "guest@haldenrowe.example", subject: "Hi" }, "channel_not_sms"],
    ["no +", { to: "15555550123" }, "invalid_recipient"], ["local", { to: "555-0123" }, "invalid_recipient"],
    ["+0", { to: "+05555550123" }, "invalid_recipient"], ["spaces", { to: "+1 555 555 0123" }, "invalid_recipient"],
    [">15d", { to: "+1555555012345678" }, "invalid_recipient"], ["2 nums", { to: "+15555550123,+15555550124" }, "invalid_recipient"],
    ["nl", { to: "+15555550123\n" }, "invalid_recipient"], ["empty", { text: "" }, "invalid_body"],
    [">1600", { text: "x".repeat(TWILIO_BODY_MAX + 1) }, "invalid_body"],
    ["800 emoji", { text: `${"🍷".repeat(800)}x` }, "invalid_body"], ["NUL", { text: "H\u0000R" }, "invalid_body"],
    ["bad tid", { tenantId: "tenant-one" }, "invalid_id"], ["upper tid", { tenantId: randomUUID().toUpperCase() }, "invalid_id"],
    ["path did", { deliveryId: `${randomUUID()}/../x` }, "invalid_id"],
  ] as const)("refuses %s before lookup or HTTP", async (_label, over, code) => {
    let lookups = 0;
    const p = prov({}, { senderFor: async () => { lookups += 1; return SENDER; } });
    const { result, received } = await obs(() => p.send(req(over), open()));
    expect([result, received.length, lookups]).toEqual([{ status: "rejected", code: `twilio_${code}` }, 0, 0]);
  });

  it("handles invalid senders and safe status evidence lookups", async () => {
    for (const [senderFor, exp] of [
      [async () => null, { status: "rejected", code: "twilio_no_sender" }],
      [async () => "5555550100", { status: "rejected", code: "twilio_invalid_sender" }],
      [async () => "+1555\u00005550100", { status: "rejected", code: "twilio_invalid_sender" }],
      [async () => 15555550100 as unknown as string, { status: "rejected", code: "twilio_invalid_sender" }],
      [async () => { throw new Error("db down"); }, { status: "failed", code: "twilio_sender_lookup" }],
    ] as const) {
      const { result, received } = await obs(() => prov({}, { senderFor }).send(req(), open()));
      expect([result, received.length]).toEqual([exp, 0]);
    }
    const [sid, mms, tid, did, signal] = [fakeMessageSid(), `MM${hex(16)}`, randomUUID(), randomUUID(), open().signal];
    const calls: unknown[] = [];
    const ok = prov({}, { findStatus: async (i, o) => { calls.push({ i, o }); return { messageSid: sid }; } });
    expect(await ok.lookup!(`zsd-${did}`, { signal, tenantId: tid, deliveryId: did }))
      .toEqual({ status: "accepted", providerMessageId: sid });
    expect(calls).toEqual([{ i: { tenantId: tid, deliveryId: did }, o: { signal } }]);
    expect(await prov({}, { findStatus: async () => ({ messageSid: mms }) })
      .lookup!(`zsd-${did}`, { signal, tenantId: tid, deliveryId: did })).toEqual({ status: "accepted", providerMessageId: mms });
    for (const [findStatus, exp] of [
      [async () => null, "no_status_evidence"], [async () => { throw new Error("db down"); }, "status_lookup"],
      [async () => ({ messageSid: "SMbad" }), "unreadable_status"],
      [async () => ({ messageSid: 7 as unknown as string }), "unreadable_status"],
    ] as const) expect(await prov({}, { findStatus }).lookup!(`zsd-${did}`, { signal, tenantId: tid, deliveryId: did }))
      .toEqual({ status: "unknown", code: `twilio_${exp}` });
    let count = 0;
    const guard = prov({}, { findStatus: async () => { count += 1; return { messageSid: sid }; } });
    for (const [k, t, d, code] of [
      [`zsd-${randomUUID()}`, tid, did, "key_mismatch"], [did, tid, did, "key_mismatch"],
      ["zsd-x", tid, "x", "invalid_id"], [`zsd-${did}`, "t", did, "invalid_id"],
    ] as const) expect(await guard.lookup!(k, { signal, tenantId: t, deliveryId: d }))
      .toEqual({ status: "unknown", code: `twilio_${code}` });
    expect(count).toBe(0);
  });

  it("validates config and parseTwilioEnv while hiding every credential", () => {
    const wt = { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK };
    const wk = { accountSid: ACCOUNT_SID, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, webhookBaseUrl: WEBHOOK };
    const defs = { baseUrl: TWILIO_DEFAULT_BASE_URL, name: "twilio", outcomeWaitMs: TWILIO_DEFAULT_OUTCOME_WAIT_MS };
    const problem = (cfg: unknown) => captureError(() =>
      createTwilioProvider({ config: cfg as TwilioConfig, senderFor: async () => SENDER, findStatus: async () => null }));
    expect(twilioConfigSchema.parse(wt)).toEqual({ ...wt, ...defs });
    expect(twilioConfigSchema.parse(wk)).toEqual({ ...wk, ...defs });
    expect(twilioConfigSchema.parse({ ...wt, authToken: AUTH_TOKEN.toUpperCase() }).authToken).toBe(AUTH_TOKEN.toUpperCase());
    expect([TWILIO_DEFAULT_BASE_URL, TWILIO_MAX_OUTCOME_WAIT_MS]).toEqual(["https://api.twilio.com", 72 * 60 * 60 * 1000]);
    for (const [cfg, re] of [
      [{ ...wt, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET }, /not both/], [{ ...wt, apiKeySid: API_KEY_SID }, /not both/],
      [{ accountSid: ACCOUNT_SID, webhookBaseUrl: WEBHOOK }, /give authToken or apiKeySid/],
      [{ ...wk, apiKeySecret: undefined }, /apiKeySecret is required/], [{ ...wk, apiKeySid: undefined }, /apiKeySid is required/],
      [{ ...wt, accountSid: `AC${hex(15)}` }, /accountSid/], [{ ...wt, accountSid: `SK${hex(16)}` }, /accountSid/],
      [{ ...wt, accountSid: ACCOUNT_SID.toUpperCase() }, /accountSid/], [{ ...wt, authToken: hex(15) }, /authToken/],
      [{ ...wt, authToken: `${hex(15)}zz` }, /authToken/], [{ ...wk, apiKeySid: `AC${hex(16)}` }, /apiKeySid/],
      [{ ...wk, apiKeySecret: "short" }, /apiKeySecret/], [{ ...wk, apiKeySecret: `${hex(16)} x` }, /printable ASCII/],
      [{ ...wk, apiKeySecret: "x".repeat(201) }, /apiKeySecret/], [{ ...wt, baseUrl: "http://api.twilio.example" }, /https/],
      [{ ...wt, baseUrl: "https://u:p@api.twilio.example" }, /credentials/], [{ ...wt, baseUrl: "bad" }, /must be a URL/],
      [{ ...wt, webhookBaseUrl: "http://api.haldenrowe.example" }, /https/], [{ ...wt, webhookBaseUrl: `${WEBHOOK}/?x=1` }, /query/],
      [{ ...wt, webhookBaseUrl: `${WEBHOOK}/#frag` }, /query/], [{ ...wt, webhookBaseUrl: undefined }, /webhookBaseUrl/],
      [{ ...wt, outcomeWaitMs: TWILIO_MAX_OUTCOME_WAIT_MS + 1 }, /outcomeWaitMs/], [{ ...wt, outcomeWaitMs: 0 }, /outcomeWaitMs/],
      [{ ...wt, outcomeWaitMs: 1.5 }, /outcomeWaitMs/], [{ ...wt, extra: true }, /extra/],
    ] as const) expect(problem(cfg)).toMatch(re);
    for (const url of ["http://127.0.0.1:9", "http://localhost:9", "https://api.twilio.example"])
      expect(() => twilioConfigSchema.parse({ ...wt, baseUrl: url })).not.toThrow();
    expect(() => twilioConfigSchema.parse({ ...wt, webhookBaseUrl: "http://127.0.0.1:8787/api" })).not.toThrow();
    expect(twilioConfigSchema.parse({ ...wt, outcomeWaitMs: TWILIO_MAX_OUTCOME_WAIT_MS }).outcomeWaitMs).toBe(TWILIO_MAX_OUTCOME_WAIT_MS);

    const [tok, sec] = [hex(16), randomBytes(24).toString("base64url")];
    for (const cfg of [{ ...wt, authToken: tok, webhookBaseUrl: "ftp://x.example" }, { ...wt, authToken: `${tok}0` },
      { ...wt, authToken: tok, apiKeySid: API_KEY_SID, apiKeySecret: sec },
      { ...wk, apiKeySecret: `${sec} ` }, { ...wk, apiKeySecret: sec, accountSid: "AC123" }]) {
      const msg = problem(cfg);
      expect(msg).toMatch(/^Invalid Twilio config: /);
      for (const s of [tok, sec, API_KEY_SECRET]) expect(msg).not.toContain(s);
    }

    const base = { TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL: WEBHOOK };
    const envErr = (env: Record<string, string | undefined>) => captureError(() => parseTwilioEnv(env));
    expect(envErr({})).toBe("Invalid environment: TWILIO_ACCOUNT_SID, TWILIO_WEBHOOK_BASE_URL");
    expect(envErr({ TWILIO_ACCOUNT_SID: ACCOUNT_SID, TWILIO_AUTH_TOKEN: AUTH_TOKEN })).toBe("Invalid environment: TWILIO_WEBHOOK_BASE_URL");
    expect(envErr(base)).toBe("Invalid environment: TWILIO_AUTH_TOKEN, or TWILIO_API_KEY_SID with TWILIO_API_KEY_SECRET");
    const pairMsg = "Invalid environment: TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET must be set together";
    expect(envErr({ ...base, TWILIO_API_KEY_SID: API_KEY_SID })).toBe(pairMsg);
    expect(envErr({ ...base, TWILIO_AUTH_TOKEN: AUTH_TOKEN, TWILIO_API_KEY_SECRET: API_KEY_SECRET })).toBe(pairMsg);
    const key = { TWILIO_API_KEY_SID: API_KEY_SID, TWILIO_API_KEY_SECRET: API_KEY_SECRET };
    const fromKey = { accountSid: ACCOUNT_SID, apiKeySid: API_KEY_SID, apiKeySecret: API_KEY_SECRET, webhookBaseUrl: WEBHOOK };
    expect(parseTwilioEnv({ ...base, TWILIO_AUTH_TOKEN: AUTH_TOKEN, X: "1" }))
      .toEqual({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK });
    expect(parseTwilioEnv({ ...base, ...key })).toEqual(fromKey);
    expect(parseTwilioEnv({ ...base, ...key, TWILIO_AUTH_TOKEN: AUTH_TOKEN })).toEqual(fromKey);
    expect(parseTwilioEnv({ ...base, ...key, TWILIO_BASE_URL: "http://127.0.0.1:4010", TWILIO_OUTCOME_WAIT_MS: "3600000" }))
      .toEqual({ ...fromKey, baseUrl: "http://127.0.0.1:4010", outcomeWaitMs: 3_600_000 });
    expect(createTwilioProvider({
      config: parseTwilioEnv({ ...base, ...key }), senderFor: async () => SENDER, findStatus: async () => null,
    }).name).toBe("twilio");

    const [badTok, host, badSec] = [`${hex(15)}zz`, `sms-${hex(6)}.example`, `${randomBytes(12).toString("base64url")} space`];
    const t1 = envErr({ ...base, TWILIO_AUTH_TOKEN: badTok, TWILIO_BASE_URL: `http://${host}`, TWILIO_WEBHOOK_BASE_URL: `http://${host}` });
    for (const s of ["Invalid environment:", "TWILIO_AUTH_TOKEN", "TWILIO_BASE_URL", "TWILIO_WEBHOOK_BASE_URL"]) expect(t1).toContain(s);
    for (const s of [badTok, host]) expect(t1).not.toContain(s);
    const t2 = envErr({ ...base, TWILIO_API_KEY_SID: `SK${hex(15)}`, TWILIO_API_KEY_SECRET: badSec, TWILIO_ACCOUNT_SID: "AC-nope" });
    expect(t2).toMatch(/TWILIO_API_KEY_SID/);
    expect(t2).toMatch(/TWILIO_API_KEY_SECRET/);
    expect(t2).toMatch(/TWILIO_ACCOUNT_SID/);
    for (const s of [badSec, "AC-nope"]) expect(t2).not.toContain(s);
    const envTok = { ...base, TWILIO_AUTH_TOKEN: AUTH_TOKEN };
    expect(envErr({ ...envTok, TWILIO_OUTCOME_WAIT_MS: "soon" })).toBe("Invalid environment: TWILIO_OUTCOME_WAIT_MS");
    expect(envErr({ ...envTok, TWILIO_OUTCOME_WAIT_MS: "1.5" })).toBe("Invalid environment: TWILIO_OUTCOME_WAIT_MS");
    expect(envErr({ ...envTok, TWILIO_OUTCOME_WAIT_MS: String(TWILIO_MAX_OUTCOME_WAIT_MS + 1) }))
      .toMatch(/^Invalid environment: TWILIO_OUTCOME_WAIT_MS: /);
    expect(envErr({ ...envTok, TWILIO_OUTCOME_WAIT_MS: "0" })).toMatch(/^Invalid environment: TWILIO_OUTCOME_WAIT_MS: /);
  });
});
