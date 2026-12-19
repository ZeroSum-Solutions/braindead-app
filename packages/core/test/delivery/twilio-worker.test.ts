// M5: real delivery worker (M3d) with Twilio adapter against Postgres and fake Twilio.
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assignSmsNumber, createSmsStatusSession, createTwilioInboundSession, createTwilioProvider,
  smsSenderNumber, smsStatusEvidence, type EdgeDependencies,
} from "../../src/index.js";
import { startFakeTwilio, type FakeTwilio } from "./fakes.js";
import { createDeliveryHarness, PRICES, type DeliveryHarness } from "./helpers.js";

const [ACCOUNT_SID, AUTH_TOKEN] = [`AC${randomBytes(16).toString("hex")}`, randomBytes(16).toString("hex")];
const [WEBHOOK_BASE, HOUR] = ["https://api.example.test", 3_600_000];
let h: DeliveryHarness, tenant: string, number: string, server: FakeTwilio, edge: EdgeDependencies, seq = 0;

beforeAll(async () => { h = await createDeliveryHarness(); edge = { db: h.database.db, clock: h.clock, generateId: randomUUID }; });
beforeEach(async () => {
  tenant = await h.tenant(); await h.credit(tenant, 100); number = `+1555555${String(1000 + ++seq)}`;
  await h.service((tx) => assignSmsNumber(tx, { tenantId: tenant, phoneNumber: number, now: h.clock.now() }));
  server = await startFakeTwilio({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
});
afterEach(async () => { await server.close(); await h.reset(); });
afterAll(async () => { await h?.close(); });

const tw = () => h.workerWith({}, {
  sms: createTwilioProvider({
    config: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK_BASE, baseUrl: server.url, outcomeWaitMs: 6 * HOUR },
    senderFor: (tid) => h.service((tx) => smsSenderNumber(tx, tid)),
    findStatus: (input) => h.service((tx) => smsStatusEvidence(tx, input)),
  }),
});
const delIs = (mid: string, m: Record<string, unknown>) => h.delIs(tenant, mid, m);
const walIs = (b: { balance: number; reserved: number }, dBal = 0, dRes = 0) => h.walIs(tenant, b, dBal, dRes);
const smsSend = async (body = "Your table is ready at 7.") => {
  const phone = `+1555556${String(1000 + ++seq)}`;
  const contactId = await h.contact(tenant, { phone, consent: { sms: "granted" } });
  return { ...(await h.enqueue(tenant, { contactId, channel: "sms", body })), phone, contactId };
};
const statusCb = (did: string, sid: string, to: string, messageStatus: string) =>
  createSmsStatusSession(edge).receive(tenant, did,
    { AccountSid: ACCOUNT_SID, MessageSid: sid, MessageStatus: messageStatus, ErrorCode: null, To: to });

describe("Twilio as the worker's SMS provider", () => {
  it("sends once with opt-out line/callback, settles lost reply via status callback, and rejects mismatch", async () => {
    const [before, { messageId, phone }, w] = [await h.wallet(tenant), await smsSend(), tw()];
    await w.runOnce();
    const [sent, d] = [server.delivered[0]!, await delIs(messageId, { status: "sent", provider: "twilio", recipient_address: phone })];
    expect([d.provider_message_id, sent]).toEqual([sent.sid, expect.objectContaining({
      to: phone, from: number, body: "Your table is ready at 7.\nReply STOP to opt out.",
      statusCallback: `${WEBHOOK_BASE}/webhooks/twilio/status/${tenant}/${d.id}`,
    })]);
    await walIs(before, -PRICES.smsSegment);
    expect(await statusCb(d.id, sent.sid, phone, "delivered")).toMatchObject({ handled: true, result: { recorded: true } });
    await w.runOnce(); expect([server.received.length, server.delivered.length, await h.captures(tenant)]).toEqual([1, 1, 1]);

    const m2 = await smsSend(); server.queue("lose-reply"); await w.runOnce();
    const u = await delIs(m2.messageId, { status: "uncertain", outcome_unknown: true });
    for (let i = 0; i < 3; i += 1) { h.clock.set((await h.delivery(tenant, m2.messageId)).next_attempt_at.getTime()); await w.runOnce(); }
    expect(server.received).toHaveLength(2);
    await delIs(m2.messageId, { status: "uncertain", last_error: "twilio_no_status_evidence" });
    const sid = server.delivered[1]!.sid;
    expect(await statusCb(u.id, sid, m2.phone, "sent")).toMatchObject({ handled: true });
    expect(await statusCb(u.id, `SM${randomBytes(16).toString("hex")}`, m2.phone, "sent"))
      .toEqual({ handled: false, reason: "message_mismatch" });
    h.clock.set((await h.delivery(tenant, m2.messageId)).next_attempt_at.getTime()); await w.runOnce();
    await delIs(m2.messageId, { status: "sent", provider_message_id: sid, outcome_unknown: false });
    expect([server.delivered.length, await h.captures(tenant)]).toEqual([2, 2]);
    await walIs(before, -2 * PRICES.smsSegment);
  });

  it("holds money and dead-letters outcome_unknown on 503 after outcome wait with one request", async () => {
    const [before, { messageId }, w] = [await h.wallet(tenant), await smsSend(), tw()];
    server.queue({ respond: 503, body: { code: 20500, message: "unavailable" } });
    await w.runOnce();
    const first = await delIs(messageId, { status: "uncertain", last_error: "twilio_503_20500" });
    h.clock.set(first.first_attempt_at.getTime() + 6 * HOUR);
    await w.runOnce();
    await delIs(messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    expect(server.received).toHaveLength(1);
    await walIs(before, 0, PRICES.smsSegment);
  });

  it.each([[429, 20429], [408, 20001], [409, 20409]])(
    "treats %i/%i as definite refusal (T-4): releases money and retries once", async (status, code) => {
      const [{ messageId }, w] = [await smsSend(), tw()];
      server.queue({ respond: status, body: { code, message: "Refused" } });
      await w.runOnce();
      await delIs(messageId, { status: "pending", outcome_unknown: false, last_error: `twilio_${status}_${code}` });
      h.clock.advance(60_000);
      await w.runOnce();
      await delIs(messageId, { status: "sent" });
      expect([server.delivered.length, await h.captures(tenant)]).toEqual([1, 1]);
    });

  it("rejects opt-out (21610), blocks denied consent, and fails with no sender number", async () => {
    const [before, optOut, w] = [await h.wallet(tenant), await smsSend(), tw()];
    server.optOut(optOut.phone);
    await w.runOnce();
    await delIs(optOut.messageId, { status: "dead", final_reason: "provider_rejected" });
    await walIs(before);
    expect(await h.rows("SELECT error_code FROM message_delivery_attempts WHERE tenant_id=$1", [tenant]))
      .toEqual([{ error_code: "twilio_400_21610" }]);
    const denied = await h.enqueue(tenant, {
      contactId: await h.contact(tenant, { phone: "+15555569999", consent: { sms: "denied" } }), channel: "sms",
    });
    await w.runOnce();
    await delIs(denied.messageId, { status: "blocked", final_reason: "consent_denied" });
    await h.service((tx) => assignSmsNumber(tx, { tenantId: tenant, phoneNumber: null, now: h.clock.now() }));
    const noSender = await smsSend();
    await w.runOnce();
    await delIs(noSender.messageId, { status: "dead", final_reason: "provider_rejected", last_error: null });
    expect(server.received).toHaveLength(1);
  });

  it("handles STOP/START via Twilio inbound session", async () => {
    const [{ phone, contactId }, w] = [await smsSend(), tw()];
    await w.runOnce();
    const inbound = createTwilioInboundSession(edge, { keywordReplies: "app" });
    const text = (Body: string) => inbound.receive(tenant, {
      AccountSid: ACCOUNT_SID, MessageSid: `SM${randomBytes(16).toString("hex")}`, From: phone, To: number, Body,
    });
    expect(await text("Stop.")).toEqual({
      handled: true, keyword: "stop",
      reply: "Halden & Rowe: You are unsubscribed and will get no more messages. Reply START to resubscribe.",
    });
    const blocked = await h.enqueue(tenant, { contactId, channel: "sms", body: "One more." });
    await w.runOnce();
    await delIs(blocked.messageId, { status: "blocked", final_reason: "suppressed" });
    expect(await text("START")).toMatchObject({ handled: true, keyword: "start" });
    const after = await h.enqueue(tenant, { contactId, channel: "sms", body: "Welcome back." });
    await w.runOnce();
    await delIs(after.messageId, { status: "sent" });
    expect(server.delivered).toHaveLength(2);
  });
});
