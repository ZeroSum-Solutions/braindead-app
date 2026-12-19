// M3d pure rules: pricing, consent, keywords, tokens, payload schema, worker config.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { messageSendRequestedSchema } from "@zs/contracts";
import {
  approvalsFromRecords, backoffMs, channelDestination, consentBlock, createDeliveryWorker,
  createFakeProvider, deliveryContentDigest, signUnsubscribeToken, smsKeyword, smsSegments, verifyUnsubscribeToken,
} from "../../src/index.js";

describe("sms, consent and keywords", () => {
  it.each([
    ["", 1], ["a".repeat(160), 1], ["a".repeat(161), 2], ["a".repeat(306), 2], ["a".repeat(307), 3],
    ["€".repeat(80), 1], ["€".repeat(81), 2], ["é".repeat(160), 1],
    ["ł".repeat(70), 1], ["ł".repeat(71), 2], ["ł".repeat(134), 2], ["ł".repeat(135), 3], ["🙂".repeat(35), 1], ["🙂".repeat(36), 2],
  ])("smsSegments(%j) = %d", (t, exp) => expect(smsSegments(t)).toBe(exp));

  it.each([
    ["email", "transactional", null, false, undefined, null], ["email", "transactional", "granted", false, undefined, null],
    ["email", "transactional", "denied", false, undefined, "consent_denied"],
    ["email", "marketing", null, false, undefined, "consent_missing"], ["email", "marketing", "granted", false, undefined, null],
    ["sms", "transactional", null, false, undefined, "consent_missing"], ["sms", "transactional", "granted", false, undefined, null],
    ["sms", "marketing", "denied", false, undefined, "consent_denied"],
    ["email", "transactional", "granted", true, undefined, "suppressed"],
    ["sms", "transactional", "granted", false, "twilio-voice:CA0", null],
    ["sms", "marketing", "granted", false, "twilio-voice:CA0", "consent_missing"],
    ["sms", "marketing", "granted", false, "web-form", null],
  ] as const)("consentBlock(%s,%s,%s,sup=%s,src=%s) = %s", (channel, purpose, consent, suppressed, source, exp) => {
    expect(consentBlock({ channel, purpose, consent, suppressed, ...(source ? { source } : {}) })).toBe(exp);
  });

  it.each([
    ["STOP", "stop"], [" stop ", "stop"], ["Stop.", "stop"], ["STOPALL", "stop"], ["Unsubscribe", "stop"],
    ["cancel", "stop"], ["end", "stop"], ["QUIT", "stop"], ["revoke", "stop"], ["opt out", "stop"], ["opt-out", "stop"],
    ["START", "start"], ["unstop", "start"], ["Yes!", "start"], ["HELP", "help"], ["info", "help"],
    ["please stop texting me", null], ["stopping by later", null], ["", null], [" ".repeat(65) + "STOP", "stop"],
    ["\n".repeat(200) + "start!!!" + " ".repeat(200), "start"], [".".repeat(100) + "HELP?", "help"],
    [" ".repeat(65) + "x".repeat(65), null], ["stop " + "x".repeat(70), null],
  ])("smsKeyword(%j) = %s", (b, exp) => expect(smsKeyword(b)).toBe(exp));
});

it("unsubscribe token, content digest, destination, payload schema, worker config and approvalsFromRecords", async () => {
  const [secret, ref] = ["unsubscribe-secret-unsubscribe-secret", { tenantId: randomUUID(), deliveryId: randomUUID() }];
  const tok = signUnsubscribeToken(secret, ref);
  expect(tok).toMatch(/^zsu1_[A-Za-z0-9_-]{64}$/);
  expect(verifyUnsubscribeToken({ current: secret }, tok)).toEqual(ref);
  const flip = tok.slice(0, 10) + (tok[10] === "A" ? "B" : "A") + tok.slice(11);
  for (const [sec, t] of [[secret, flip], ["other-secret-other-secret-other", tok],
    [secret, tok.replace("zsu1_", "zsb1_")], [secret, `${tok}=`]] as const)
    expect(verifyUnsubscribeToken({ current: sec }, t)).toBeNull();

  const ids = { messageId: randomUUID(), contactId: randomUUID() };
  const base = { ...ids, channel: "email", purpose: "transactional", subject: "Hello", body: "See you Tuesday." } as const;
  const d = deliveryContentDigest(base);
  expect([deliveryContentDigest({ ...base }), deliveryContentDigest({ ...base, destination: null })]).toEqual([d, d]);
  for (const p of [{ body: "Wed" }, { subject: "Hi" }, { contactId: randomUUID() }, { purpose: "marketing" as const },
    { messageId: randomUUID() }, { destination: "ana@example.com" }]) expect(deliveryContentDigest({ ...base, ...p })).not.toBe(d);
  expect(deliveryContentDigest({ ...base, destination: "a.new@example.com" }))
    .not.toBe(deliveryContentDigest({ ...base, destination: "a@example.com" }));

  const c = { normalized_email: "ana@example.com", e164_phone: "+15555550123" };
  expect([channelDestination("email", c), channelDestination("sms", c),
    channelDestination("email", { ...c, normalized_email: "x@placeholder.invalid" }),
    channelDestination("sms", { ...c, e164_phone: null })]).toEqual(["ana@example.com", "+15555550123", null, null]);

  const okEmail = { ...ids, channel: "email", purpose: "transactional", subject: "Hi", body: "x" };
  expect(messageSendRequestedSchema.safeParse(okEmail).success).toBe(true);
  expect(messageSendRequestedSchema.parse({ ...ids, channel: "sms", purpose: "marketing", body: "x" }).subject).toBeNull();
  for (const bad of [{ ...ids, channel: "email", purpose: "transactional", body: "x" },
    { ...okEmail, subject: "a\nBcc: x" }, { ...ids, channel: "sms", purpose: "marketing", subject: "Hi", body: "x" },
    { ...ids, channel: "sms", purpose: "marketing", body: "x", to: "+15555550100" }])
    expect(messageSendRequestedSchema.safeParse(bad).success).toBe(false);

  const clock = { now: () => new Date("2026-10-20T09:00:00.000Z") };
  const prov = createFakeProvider({ clock });
  const deps = { service: async () => { throw new Error("unused"); }, providers: { email: prov, sms: prov },
    approvals: { check: async () => "approved" as const }, clock, generateId: randomUUID };
  const cfg = { workerId: "w", pricing: { email: 1, smsSegment: 1 },
    unsubscribe: { secret: "x".repeat(32), baseUrl: "https://api.example.test/public/v1/unsubscribe" } };
  expect(createDeliveryWorker({ ...deps, config: cfg }).config)
    .toMatchObject({ leaseMs: 60_000, providerTimeoutMs: 15_000, maxAttempts: 6 });
  expect(() => createDeliveryWorker({ ...deps, config: { ...cfg, leaseMs: 10_000, providerTimeoutMs: 6_000 } })).toThrow(/half of leaseMs/);
  expect(() => createDeliveryWorker({ ...deps, config: { ...cfg, unsubscribe: { ...cfg.unsubscribe, secret: "short" } } })).toThrow();
  expect([1, 2, 3, 4, 10].map((a) => backoffMs(a, 1_000, 5_000))).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);

  for (const [found, exp] of [[null, "missing"], [{ kind: "direct" }, "approved"], [{ kind: "stored", standing: "approved" }, "approved"],
    [{ kind: "stored", standing: "pending" }, "missing"], [{ kind: "stored", standing: "revoked" }, "revoked"],
    [{ kind: "stored", standing: "expired" }, "revoked"], [{ kind: "stored", standing: "rejected" }, "revoked"]] as const) {
    const seen: unknown[] = [];
    const port = approvalsFromRecords(async (_tx, t, a, now) => { seen.push([t, a, now.toISOString()]); return found; }, clock);
    expect(await port.check({} as never, { tenantId: "t", actionId: "a", messageId: "m", contentDigest: "d" })).toBe(exp);
    expect(seen).toEqual([["t", "a", "2026-10-20T09:00:00.000Z"]]);
  }
});
