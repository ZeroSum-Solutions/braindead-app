// M3d re-check at delivery and the stop paths (delivery.md D-6, D-9).
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SUPPRESSION_RECORD_ACTION } from "@zs/contracts";
import { ACTION_PERMISSIONS, directDispatch } from "../../src/edge/session.js";
import {
  createInboundSmsSession, createUnsubscribeSession, DEFAULT_SMS_REPLIES,
  recordSuppression, signUnsubscribeToken, suppressionTargetId, type EdgeDependencies,
} from "../../src/index.js";
import { createDeliveryHarness, PRICES, UNSUBSCRIBE_SECRET, type DeliveryHarness } from "./helpers.js";

let h: DeliveryHarness, tenant: string, edge: EdgeDependencies;
beforeAll(async () => { h = await createDeliveryHarness(); edge = { db: h.database.db, clock: h.clock, generateId: randomUUID }; });
beforeEach(async () => { tenant = await h.tenant(); await h.credit(tenant, 1_000); });
afterEach(async () => { await h.reset(); });
afterAll(async () => { await h?.close(); });

const delIs = (mid: string, m: Record<string, unknown>, tid = tenant) => h.delIs(tid, mid, m);

describe("consent and approval re-checked at delivery (D-6)", () => {
  it("blocks a send whose consent was withdrawn after approval, and charges nothing", async () => {
    const [cid, before] = [await h.contact(tenant, { consent: { email: "granted" } }), await h.wallet(tenant)];
    const { messageId } = await h.enqueue(tenant, { contactId: cid, purpose: "marketing" });
    await h.setConsent(tenant, cid, "email", "denied");
    await h.worker().runOnce();
    await delIs(messageId, { status: "blocked", final_reason: "consent_denied", attempts: 0 });
    expect(h.provider.calls).toHaveLength(0);
    await h.walIs(tenant, before);
  });

  it.each([
    ["marketing email with no grant", { channel: "email", purpose: "marketing" }, {}, "blocked", "consent_missing"],
    ["transactional SMS with no grant", { channel: "sms", purpose: "transactional" }, {}, "blocked", "consent_missing"],
    ["transactional email denied", { channel: "email", purpose: "transactional" }, { email: "denied" }, "blocked", "consent_denied"],
    ["transactional email with no record", { channel: "email", purpose: "transactional" }, {}, "sent", null],
    ["marketing SMS granted", { channel: "sms", purpose: "marketing" }, { sms: "granted" }, "sent", null],
  ] as const)("%s", async (_, message, consent, status, final_reason) => {
    const { messageId } = await h.enqueue(tenant, { contactId: await h.contact(tenant, { phone: "+15555550100", consent }), ...message });
    await h.worker().runOnce();
    await delIs(messageId, { status, final_reason });
  });

  it("blocks revoked or missing approvals and contacts without a usable address", async () => {
    const revoked = await h.enqueue(tenant, { contactId: await h.contact(tenant) });
    h.approvals.revoke(tenant, revoked.approvalId);
    const items = [
      [revoked, "approval_revoked"],
      [await h.enqueue(tenant, { contactId: await h.contact(tenant), approve: false }), "approval_missing"],
      [await h.enqueue(tenant, { contactId: await h.contact(tenant, { email: `u-${randomUUID()}@placeholder.invalid` }) }), "no_address"],
      [await h.enqueue(tenant, { contactId: await h.contact(tenant, { email: `u-${randomUUID().slice(0, 8)}@example.invalid` }) }),
        "no_address"],
      [await h.enqueue(tenant, { contactId: await h.contact(tenant, { consent: { sms: "granted" } }), channel: "sms" }), "no_address"],
    ] as const;
    await h.worker().runOnce();
    for (const [enq, final_reason] of items) await delIs(enq.messageId, { status: "blocked", final_reason });
    expect(h.provider.calls).toHaveLength(0);
  });

  it.each(["consent", "suppression_or_revoke"] as const)(
    "re-checks before retry (%s): asks provider for uncertain send, never resends", async (mode) => {
      const [worker, isConsent] = [h.worker(), mode === "consent"];
      const cOpts = isConsent ? { consent: { email: "granted" as const } } : {};
      const [c1, c2] = [await h.contact(tenant, cOpts), await h.contact(tenant, cOpts)];
      const purpose = isConsent ? "marketing" : "transactional";
      const delivered = await h.enqueue(tenant, { contactId: c1, purpose });
      h.provider.queue("lose-reply");
      await worker.runOnce();
      const other = await h.enqueue(tenant, { contactId: c2, purpose });
      h.provider.queue("timeout");
      await worker.runOnce();
      if (isConsent) {
        await h.setConsent(tenant, c1, "email", "denied");
        await h.setConsent(tenant, c2, "email", "denied");
      } else {
        await h.suppress(tenant, "email", (await h.delivery(tenant, delivered.messageId)).recipient_address);
        h.approvals.revoke(tenant, other.approvalId);
      }
      const [before, calls] = [await h.wallet(tenant), h.provider.calls.length];
      h.clock.advance(5_000);
      await worker.runOnce();
      expect([h.provider.calls.length, h.provider.lookups.length]).toEqual([calls, 2]);
      await delIs(delivered.messageId, { status: "sent" });
      await delIs(other.messageId, { status: "blocked", final_reason: isConsent ? "consent_denied" : "approval_revoked" });
      await h.walIs(tenant, before, -PRICES.email, -2 * PRICES.email);
    });
});

describe("suppression and unsubscribe (D-9)", () => {
  it("one-click unsubscribe suppresses idempotently, rejects bad/cross-tenant tokens, and honors rotation", async () => {
    const cid = await h.contact(tenant);
    const { messageId } = await h.enqueue(tenant, { contactId: cid });
    await h.worker().runOnce();
    const delivery = await delIs(messageId, { status: "sent" });
    const session = createUnsubscribeSession(edge, { current: UNSUBSCRIBE_SECRET });
    const token = signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: tenant, deliveryId: delivery.id });
    expect([await session.check(token), await h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [tenant]),
      await session.unsubscribe(token), await session.unsubscribe(token)]).toEqual([
      { valid: true }, [], { channel: "email", suppressed: true, changed: true }, { channel: "email", suppressed: true, changed: true },
    ]);
    expect([await h.rows("SELECT channel, address, reason FROM suppressions WHERE tenant_id=$1", [tenant]),
      await h.rows("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'", [tenant])])
      .toEqual([[{ channel: "email", address: delivery.recipient_address, reason: "unsubscribe" }], [expect.any(Object)]]);
    const next = await h.enqueue(tenant, { contactId: cid });
    await h.worker().runOnce();
    await delIs(next.messageId, { status: "blocked", final_reason: "suppressed" });

    const otherTenant = await h.tenant();
    for (const bad of [
      signUnsubscribeToken("another-secret-another-secret-12345", { tenantId: tenant, deliveryId: delivery.id }),
      "zsu1_garbage", signUnsubscribeToken(UNSUBSCRIBE_SECRET, { tenantId: otherTenant, deliveryId: delivery.id }),
    ]) await expect(session.unsubscribe(bad)).rejects.toMatchObject({ code: "NotFound" });
    expect(await h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [otherTenant])).toHaveLength(0);
    const rotated = createUnsubscribeSession(edge, { current: "rotated-secret-rotated-secret-123456", previous: UNSUBSCRIBE_SECRET });
    expect(await rotated.unsubscribe(token)).toMatchObject({ suppressed: true });
  });

  it("handles SMS STOP/START/HELP, redelivery, padded STOP, lasting reasons, ID bounds and tenant isolation", async () => {
    const [phone, sms] = ["+15555550142", createInboundSmsSession(edge, tenant)];
    const rx = (from: string, body: string, providerMessageId: string) => sms.receive({ from, body, providerMessageId });
    const cid = await h.contact(tenant, { phone, consent: { sms: "granted" } });
    expect([await rx(phone, "When is my appointment?", "in-1"), await rx(phone, "help", "in-2"),
      await rx(phone, "  Stop! ", "in-3"), await rx(phone, "  Stop! ", "in-3")]).toEqual([
      { keyword: null, reply: null }, { keyword: "help", reply: DEFAULT_SMS_REPLIES.help },
      { keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop }, { keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop },
    ]);
    expect(await h.rows("SELECT reason, source FROM suppressions WHERE tenant_id=$1", [tenant]))
      .toEqual([{ reason: "stop", source: "sms:in-3" }]);
    expect(await h.rows("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'", [tenant])).toHaveLength(1);
    const blocked = await h.enqueue(tenant, { contactId: cid, channel: "sms" });
    await h.worker().runOnce();
    await delIs(blocked.messageId, { status: "blocked", final_reason: "suppressed" });
    expect(await rx(phone, "START", "in-4")).toEqual({ keyword: "start", reply: DEFAULT_SMS_REPLIES.start });
    expect(await h.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [tenant])).toHaveLength(0);
    const allowed = await h.enqueue(tenant, { contactId: cid, channel: "sms" });
    await h.worker().runOnce();
    await delIs(allowed.messageId, { status: "sent" });

    const padded = "+15555550143";
    const padC = await h.contact(tenant, { phone: padded, consent: { sms: "granted" } });
    expect(await rx(padded, `${" ".repeat(65)}STOP`, "in-pad-1")).toEqual({ keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop });
    const padMsg = await h.enqueue(tenant, { contactId: padC, channel: "sms" });
    await h.worker().runOnce();
    await delIs(padMsg.messageId, { status: "blocked", final_reason: "suppressed" });

    await h.suppress(tenant, "sms", "+15555550149", "complaint", "carrier");
    expect(await rx("+15555550149", "start", "in-5")).toEqual({ keyword: "start", reply: null });
    expect(await h.rows("SELECT reason FROM suppressions WHERE tenant_id=$1 AND address=$2", [tenant, "+15555550149"]))
      .toEqual([{ reason: "complaint" }]);

    const locked = "+15555550145";
    await rx(locked, "STOP", "in-7");
    const run = directDispatch(edge, tenant, randomUUID(), async () => {});
    const manual = (reason: "manual" | "stop") => recordSuppression({
      actionType: SUPPRESSION_RECORD_ACTION,
      target: { tenantId: tenant, type: "suppression", id: suppressionTargetId(tenant, "sms", locked) },
      approvalReference: { tenantId: tenant, id: randomUUID() }, idempotencyKey: `operator:${randomUUID()}`,
      payload: { channel: "sms", address: locked, reason, source: "operator" },
    }, { dispatch: run });
    expect([await manual("manual"), await manual("stop"), await rx(locked, "START", "in-8")]).toEqual([
      { channel: "sms", suppressed: true, changed: true }, { channel: "sms", suppressed: true, changed: false },
      { keyword: "start", reply: null },
    ]);
    expect(await h.rows("SELECT reason, source FROM suppressions WHERE tenant_id=$1 AND address=$2", [tenant, locked]))
      .toEqual([{ reason: "manual", source: "operator" }]);

    expect(await rx("+15555550146", "STOP", "S".repeat(180))).toEqual({ keyword: "stop", reply: DEFAULT_SMS_REPLIES.stop });
    await expect(rx("+15555550147", "STOP", "S".repeat(181))).rejects.toMatchObject({ code: "ValidationFailed" });

    const other = await h.tenant();
    await h.credit(other, 100);
    const otherC = await h.contact(other, { phone: "+15555550144", consent: { sms: "granted" } });
    await rx("+15555550144", "STOP", "in-6");
    const otherMsg = await h.enqueue(other, { contactId: otherC, channel: "sms" });
    await h.worker().runOnce();
    await delIs(otherMsg.messageId, { status: "sent" }, other);
    expect(await h.database.db.tenant(other, async (tx) =>
      (await tx.query("SELECT * FROM suppressions WHERE tenant_id=$1", [tenant])).rowCount)).toBe(0);
    expect(Object.keys(ACTION_PERMISSIONS).filter((t) => t.startsWith("suppression."))).toEqual([]);
  });
});
