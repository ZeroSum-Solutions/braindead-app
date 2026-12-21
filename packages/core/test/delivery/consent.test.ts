// M3d re-check at delivery and the stop paths (delivery.md D-6, D-9).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SUPPRESSION_RECORD_ACTION } from "@zs/contracts";
import { ACTION_PERMISSIONS, directDispatch } from "../../src/edge/session.js";
import {
  createInboundSmsSession, createUnsubscribeSession, DEFAULT_SMS_REPLIES,
  recordSuppression, signUnsubscribeToken, suppressionTargetId,
} from "../../src/index.js";
import { PRICES, UNSUBSCRIBE_SECRET, useDeliverySuite } from "./helpers.js";

const s = useDeliverySuite({ credit: 1_000 });

describe("consent and approval re-checked at delivery (D-6)", () => {
  it("blocks a send whose consent was withdrawn after approval, and charges nothing", async () => {
    const [before, { contactId, messageId }] = [
      await s.wal(), await s.send({ consent: { email: "granted" }, purpose: "marketing" }),
    ];
    await s.h.setConsent(s.tenant, contactId, "email", "denied");
    await s.h.worker().runOnce();
    await s.delIs(messageId, { status: "blocked", final_reason: "consent_denied", attempts: 0 });
    expect(s.h.provider.calls).toHaveLength(0);
    await s.walIs(before);
  });

  it.each([
    ["marketing email with no grant", { channel: "email", purpose: "marketing" }, {}, "blocked", "consent_missing"],
    ["transactional SMS with no grant", { channel: "sms", purpose: "transactional" }, {}, "blocked", "consent_missing"],
    ["transactional email denied", { channel: "email", purpose: "transactional" }, { email: "denied" }, "blocked", "consent_denied"],
    ["transactional email with no record", { channel: "email", purpose: "transactional" }, {}, "sent", null],
    ["marketing SMS granted", { channel: "sms", purpose: "marketing" }, { sms: "granted" }, "sent", null],
  ] as const)("%s", async (_, message, consent, status, final_reason) => {
    const { messageId } = await s.send({ phone: "+15555550100", consent, ...message });
    await s.h.worker().runOnce();
    await s.delIs(messageId, { status, final_reason });
  });

  it("blocks revoked or missing approvals and contacts without a usable address", async () => {
    const revoked = await s.send();
    s.h.approvals.revoke(s.tenant, revoked.approvalId);
    const items = [
      [revoked, "approval_revoked"], [await s.send({ approve: false }), "approval_missing"],
      [await s.send({ email: `u-${randomUUID()}@placeholder.invalid` }), "no_address"],
      [await s.send({ email: `u-${randomUUID().slice(0, 8)}@example.invalid` }), "no_address"],
      [await s.send({ consent: { sms: "granted" }, channel: "sms" }), "no_address"],
    ] as const;
    await s.h.worker().runOnce();
    for (const [enq, final_reason] of items) await s.delIs(enq.messageId, { status: "blocked", final_reason });
    expect(s.h.provider.calls).toHaveLength(0);
  });

  it.each(["consent", "suppression_or_revoke"] as const)(
    "re-checks before retry (%s): asks provider for uncertain send, never resends", async (mode) => {
      const [w, isC] = [s.h.worker(), mode === "consent"];
      const opts = isC ? { consent: { email: "granted" as const }, purpose: "marketing" as const } : { purpose: "transactional" as const };
      const delivered = await s.send(opts); s.h.provider.queue("lose-reply"); await w.runOnce();
      const other = await s.send(opts); s.h.provider.queue("timeout"); await w.runOnce();
      if (isC) {
        await s.h.setConsent(s.tenant, delivered.contactId, "email", "denied");
        await s.h.setConsent(s.tenant, other.contactId, "email", "denied");
      } else {
        await s.h.suppress(s.tenant, "email", (await s.h.delivery(s.tenant, delivered.messageId)).recipient_address);
        s.h.approvals.revoke(s.tenant, other.approvalId);
      }
      const [before, calls] = [await s.h.wallet(s.tenant), s.h.provider.calls.length];
      await s.step(w, 5_000);
      expect([s.h.provider.calls.length, s.h.provider.lookups.length]).toEqual([calls, 2]);
      await s.delIs(delivered.messageId, { status: "sent" });
      await s.delIs(other.messageId, { status: "blocked", final_reason: isC ? "consent_denied" : "approval_revoked" });
      await s.walIs(before, -PRICES.email, -2 * PRICES.email);
    });
});

describe("suppression and unsubscribe (D-9)", () => {
  it("one-click unsubscribe suppresses idempotently, rejects bad/cross-tenant tokens, and honors rotation", async () => {
    const { contactId, messageId } = await s.send();
    await s.h.worker().runOnce();
    const delivery = await s.delIs(messageId, { status: "sent" });
    const session = createUnsubscribeSession(s.h.edge, { current: UNSUBSCRIBE_SECRET });
    const token = signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: s.tenant, deliveryId: delivery.id });
    expect([await session.check(token), await s.h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [s.tenant]),
      await session.unsubscribe(token), await session.unsubscribe(token)]).toEqual([
      { valid: true }, [], { channel: "email", suppressed: true, changed: true }, { channel: "email", suppressed: true, changed: true },
    ]);
    expect([await s.h.rows("SELECT channel, address, reason FROM suppressions WHERE tenant_id=$1", [s.tenant]),
      await s.h.rows("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'", [s.tenant])])
      .toEqual([[{ channel: "email", address: delivery.recipient_address, reason: "unsubscribe" }], [expect.any(Object)]]);
    const next = await s.h.enqueue(s.tenant, { contactId });
    await s.h.worker().runOnce(); await s.delIs(next.messageId, { status: "blocked", final_reason: "suppressed" });

    const otherTenant = await s.h.tenant();
    for (const bad of [
      signUnsubscribeToken("another-secret-another-secret-12345", { tenantId: s.tenant, deliveryId: delivery.id }),
      "zsu1_garbage", signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: otherTenant, deliveryId: delivery.id }),
    ]) await expect(session.unsubscribe(bad)).rejects.toMatchObject({ code: "NotFound" });
    expect(await s.h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [otherTenant])).toHaveLength(0);
    const rotated = createUnsubscribeSession(s.h.edge, { current: "rotated-secret-rotated-secret-123456", previous: UNSUBSCRIBE_SECRET });
    expect(await rotated.unsubscribe(token)).toMatchObject({ suppressed: true });
  });

  it("handles SMS STOP/START/HELP, redelivery, padded STOP, lasting reasons, ID bounds and tenant isolation", async () => {
    const [phone, sms] = ["+15555550142", createInboundSmsSession(s.h.edge, s.tenant)];
    const rx = (from: string, body: string, providerMessageId: string) => sms.receive({ from, body, providerMessageId });
    const cid = await s.h.contact(s.tenant, { phone, consent: { sms: "granted" } });
    expect([await rx(phone, "When is my appointment?", "in-1"), await rx(phone, "help", "in-2"),
      await rx(phone, "  Stop! ", "in-3"), await rx(phone, "  Stop! ", "in-3"),
      await s.h.rows("SELECT reason, source FROM suppressions WHERE tenant_id=$1", [s.tenant]),
      (await s.h.rows("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'", [s.tenant])).length]).toEqual([
      { keyword: null, reply: null }, { keyword: "help", reply: DEFAULT_SMS_REPLIES.help },
      { keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop }, { keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop },
      [{ reason: "stop", source: "sms:in-3" }], 1,
    ]);
    const blocked = await s.h.enqueue(s.tenant, { contactId: cid, channel: "sms" });
    await s.h.worker().runOnce(); await s.delIs(blocked.messageId, { status: "blocked", final_reason: "suppressed" });
    expect([await rx(phone, "START", "in-4"), await s.h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [s.tenant])])
      .toEqual([{ keyword: "start", reply: DEFAULT_SMS_REPLIES.start }, []]);
    const allowed = await s.h.enqueue(s.tenant, { contactId: cid, channel: "sms" });
    await s.h.worker().runOnce(); await s.delIs(allowed.messageId, { status: "sent" });

    const padC = await s.h.contact(s.tenant, { phone: "+15555550143", consent: { sms: "granted" } });
    expect(await rx("+15555550143", `${" ".repeat(65)}STOP`, "in-pad-1")).toEqual({ keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop });
    const padMsg = await s.h.enqueue(s.tenant, { contactId: padC, channel: "sms" });
    await s.h.worker().runOnce(); await s.delIs(padMsg.messageId, { status: "blocked", final_reason: "suppressed" });

    await s.h.suppress(s.tenant, "sms", "+15555550149", "complaint", "carrier");
    expect([await rx("+15555550149", "start", "in-5"),
      await s.h.rows("SELECT reason FROM suppressions WHERE tenant_id=$1 AND address=$2", [s.tenant, "+15555550149"])])
      .toEqual([{ keyword: "start", reply: null }, [{ reason: "complaint" }]]);

    const locked = "+15555550145"; await rx(locked, "STOP", "in-7");
    const run = directDispatch(s.h.edge, s.tenant, randomUUID(), async () => {});
    const manual = (reason: "manual" | "stop") => recordSuppression({
      actionType: SUPPRESSION_RECORD_ACTION,
      target: { tenantId: s.tenant, type: "suppression", id: suppressionTargetId(s.tenant, "sms", locked) },
      approvalReference: { tenantId: s.tenant, id: randomUUID() }, idempotencyKey: `operator:${randomUUID()}`,
      payload: { channel: "sms", address: locked, reason, source: "operator" },
    }, { dispatch: run });
    expect([await manual("manual"), await manual("stop"), await rx(locked, "START", "in-8"),
      await s.h.rows("SELECT reason, source FROM suppressions WHERE tenant_id=$1 AND address=$2", [s.tenant, locked])]).toEqual([
      { channel: "sms", suppressed: true, changed: true }, { channel: "sms", suppressed: true, changed: false },
      { keyword: "start", reply: null }, [{ reason: "manual", source: "operator" }],
    ]);
    expect(await rx("+15555550146", "STOP", "S".repeat(180))).toEqual({ keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop });
    await expect(rx("+15555550147", "STOP", "S".repeat(181))).rejects.toMatchObject({ code: "ValidationFailed" });

    const other = await s.h.tenant(); await s.h.credit(other, 100);
    const otherC = await s.h.contact(other, { phone: "+15555550144", consent: { sms: "granted" } });
    await rx("+15555550144", "STOP", "in-6");
    const otherMsg = await s.h.enqueue(other, { contactId: otherC, channel: "sms" });
    await s.h.worker().runOnce(); await s.delIs(otherMsg.messageId, { status: "sent" }, other);
    expect([await s.h.database.db.tenant(other, async (tx) =>
      (await tx.query("SELECT * FROM suppressions WHERE tenant_id=$1", [s.tenant])).rowCount),
      Object.keys(ACTION_PERMISSIONS).filter((t) => t.startsWith("suppression."))]).toEqual([0, []]);
  });
});
