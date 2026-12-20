// M5: real delivery worker (M3d) with Twilio adapter against Postgres and fake Twilio.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assignSmsNumber, createSmsStatusSession, createTwilioInboundSession, createTwilioProvider, smsSenderNumber, smsStatusEvidence,
} from "../../src/index.js";
import { fakeMessageSid, startFakeTwilio, type FakeTwilio } from "./fakes.js";
import { PRICES, useDeliverySuite } from "./helpers.js";

const [ACCOUNT_SID, AUTH_TOKEN] = [`AC${randomBytes(16).toString("hex")}`, randomBytes(16).toString("hex")];
const [WEBHOOK_BASE, HOUR] = ["https://api.example.test", 3_600_000];
let number = "", server: FakeTwilio, seq = 0;
const s = useDeliverySuite({
  credit: 100,
  each: async (h, tid) => {
    number = `+1555555${String(1000 + ++seq)}`;
    await h.service((tx) => assignSmsNumber(tx, { tenantId: tid, phoneNumber: number, now: h.clock.now() }));
    server = await startFakeTwilio({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN });
  },
  after: async () => { await server.close(); },
});
const tw = () => s.h.workerWith({}, {
  sms: createTwilioProvider({
    config: { accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN, webhookBaseUrl: WEBHOOK_BASE, baseUrl: server.url, outcomeWaitMs: 6 * HOUR },
    senderFor: (tid) => s.h.service((tx) => smsSenderNumber(tx, tid)),
    findStatus: (input) => s.h.service((tx) => smsStatusEvidence(tx, input)),
  }),
});
const statusCb = (did: string, sid: string, to: string, messageStatus: string) =>
  createSmsStatusSession(s.h.edge).receive(s.tenant, did,
    { AccountSid: ACCOUNT_SID, MessageSid: sid, MessageStatus: messageStatus, ErrorCode: null, To: to });

describe("Twilio as the worker's SMS provider", () => {
  it("sends once with opt-out line/callback, settles lost reply via status callback, and rejects mismatch", async () => {
    const [before, { messageId, phone }, w] = [await s.h.wallet(s.tenant), await s.smsSend(), tw()];
    await w.runOnce();
    const [sent, d] = [server.delivered[0]!, await s.delIs(messageId, { status: "sent", provider: "twilio", recipient_address: phone })];
    expect([d.provider_message_id, sent, await statusCb(d.id, sent.sid, phone, "delivered")]).toEqual([
      sent.sid, expect.objectContaining({ to: phone, from: number, body: "Your table is ready at 7.\nReply STOP to opt out.",
        statusCallback: `${WEBHOOK_BASE}/webhooks/twilio/status/${s.tenant}/${d.id}` }),
      expect.objectContaining({ handled: true, result: expect.objectContaining({ recorded: true }) }),
    ]);
    await s.walIs(before, -PRICES.smsSegment);
    await w.runOnce(); expect([server.received.length, server.delivered.length, await s.h.captures(s.tenant)]).toEqual([1, 1, 1]);

    const m2 = await s.smsSend(); server.queue("lose-reply"); await w.runOnce();
    const u = await s.delIs(m2.messageId, { status: "uncertain", outcome_unknown: true });
    for (let i = 0; i < 3; i += 1) { s.set((await s.del(m2.messageId)).next_attempt_at.getTime()); await w.runOnce(); }
    expect(server.received).toHaveLength(2);
    await s.delIs(m2.messageId, { status: "uncertain", last_error: "twilio_no_status_evidence" });
    const sid = server.delivered[1]!.sid;
    expect([await statusCb(u.id, sid, m2.phone, "sent"), await statusCb(u.id, fakeMessageSid(), m2.phone, "sent")])
      .toEqual([expect.objectContaining({ handled: true }), { handled: false, reason: "message_mismatch" }]);
    s.h.clock.set((await s.h.delivery(s.tenant, m2.messageId)).next_attempt_at.getTime()); await w.runOnce();
    await s.delIs(m2.messageId, { status: "sent", provider_message_id: sid, outcome_unknown: false });
    expect([server.delivered.length, await s.h.captures(s.tenant)]).toEqual([2, 2]);
    await s.walIs(before, -2 * PRICES.smsSegment);
  });

  it("holds money and dead-letters outcome_unknown on 503 after outcome wait with one request", async () => {
    const [before, { messageId }, w] = [await s.h.wallet(s.tenant), await s.smsSend(), tw()];
    server.queue({ respond: 503, body: { code: 20500, message: "unavailable" } }); await w.runOnce();
    const first = await s.delIs(messageId, { status: "uncertain", last_error: "twilio_503_20500" });
    s.h.clock.set(first.first_attempt_at.getTime() + 6 * HOUR); await w.runOnce();
    await s.delIs(messageId, { status: "dead", final_reason: "outcome_unknown", outcome_unknown: true });
    expect(server.received).toHaveLength(1); await s.walIs(before, 0, PRICES.smsSegment);
  });

  it.each([[429, 20429], [408, 20001], [409, 20409]])(
    "treats %i/%i as definite refusal (T-4): releases money and retries once", async (status, code) => {
      const [{ messageId }, w] = [await s.smsSend(), tw()];
      server.queue({ respond: status, body: { code, message: "Refused" } }); await w.runOnce();
      await s.delIs(messageId, { status: "pending", outcome_unknown: false, last_error: `twilio_${status}_${code}` });
      await s.step(w, 60_000); await s.delIs(messageId, { status: "sent" });
      expect([server.delivered.length, await s.h.captures(s.tenant)]).toEqual([1, 1]);
    });

  it("rejects opt-out (21610), blocks denied consent, and fails with no sender number", async () => {
    const [before, optOut, w] = [await s.h.wallet(s.tenant), await s.smsSend(), tw()];
    server.optOut(optOut.phone); await w.runOnce();
    await s.delIs(optOut.messageId, { status: "dead", final_reason: "provider_rejected" });
    await s.walIs(before);
    expect(await s.h.rows("SELECT error_code FROM message_delivery_attempts WHERE tenant_id=$1", [s.tenant]))
      .toEqual([{ error_code: "twilio_400_21610" }]);
    const denied = await s.send({ phone: "+15555569999", consent: { sms: "denied" }, channel: "sms" });
    await w.runOnce(); await s.delIs(denied.messageId, { status: "blocked", final_reason: "consent_denied" });
    await s.h.service((tx) => assignSmsNumber(tx, { tenantId: s.tenant, phoneNumber: null, now: s.h.clock.now() }));
    const noSender = await s.smsSend(); await w.runOnce();
    await s.delIs(noSender.messageId, { status: "dead", final_reason: "provider_rejected", last_error: null });
    expect(server.received).toHaveLength(1);
  });

  it("handles STOP/START via Twilio inbound session", async () => {
    const [{ phone, contactId }, w] = [await s.smsSend(), tw()]; await w.runOnce();
    const inbound = createTwilioInboundSession(s.h.edge, { keywordReplies: "app" });
    const text = (Body: string) => inbound.receive(s.tenant, {
      AccountSid: ACCOUNT_SID, MessageSid: fakeMessageSid(), From: phone, To: number, Body,
    });
    expect(await text("Stop.")).toEqual({
      handled: true, keyword: "stop",
      reply: "Halden & Rowe: You are unsubscribed and will get no more messages. Reply START to resubscribe.",
    });
    const blocked = await s.h.enqueue(s.tenant, { contactId, channel: "sms", body: "One more." });
    await w.runOnce(); await s.delIs(blocked.messageId, { status: "blocked", final_reason: "suppressed" });
    expect(await text("START")).toMatchObject({ handled: true, keyword: "start" });
    const after = await s.h.enqueue(s.tenant, { contactId, channel: "sms", body: "Welcome back." });
    await w.runOnce(); await s.delIs(after.messageId, { status: "sent" });
    expect(server.delivered).toHaveLength(2);
  });
});
