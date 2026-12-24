// Order reply drafts (connections.md C-31, C-33): the lookup is faked at the port, the rest runs for real under zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ORDER_REPLY_DRAFT_ACTION, type OrderStatus, type ShopifyOrderLookupResponse } from "@zs/contracts";
import {
  ConnectorUnavailable, createFakeProvider, createSession, orderReplyBody, type ConnectorPort, type EdgeDependencies, type FakeProvider, type ShopifyPort,
} from "../../src/index.js";
import { memberDispatch } from "../../src/edge/session.js";
import { catchActionError, createTestEnv, expectErr, makeDeliveryWorker, makeGate, mkCmd, type TestEnv } from "../kit.js";

const START = "2026-12-01T09:00:00.000Z";
const ORDER: OrderStatus = {
  name: "#1001", placedAt: "2026-11-20T03:00:00.000Z", cancelled: false, progress: "shipped", truncated: false,
  shipments: [{ status: "in_transit", parcels: [
    { carrier: "Royal Mail", trackingNumber: "AB123", trackingUrl: "https://track.example.com/AB123" }] }],
};
type Ask = Parameters<ShopifyPort["orderLookup"]>[0];

let env: TestEnv, owner: string, staff: string, connId: string, provider: FakeProvider;
let phone = 1000, asked: Ask[], charged: string[], limited: boolean, during: (() => Promise<unknown>) | null, answer: ShopifyOrderLookupResponse | Error;
const extra = (): Partial<EdgeDependencies> => ({ connections: {
  orderReplies: true,
  connector: {} as ConnectorPort, stateSecrets: { current: "s".repeat(40) },
  limiter: { take: async (c) => {
    charged = [...charged, ...c.map((x) => x.key)];
    return limited ? { ok: false, retryAfterSeconds: 9 } : { ok: true };
  } },
  shopify: { orderLookup: async (r: Ask) => {
    asked = [...asked, r];
    await during?.();
    if (answer instanceof Error) throw answer;
    return answer;
  } } as unknown as ShopifyPort,
} });
const s = (actor = staff, tenant = env.a) => env.session(tenant, actor, extra());
const matched = (order = ORDER): ShopifyOrderLookupResponse => ({ outcome: "matched", connectionId: connId, orderId: "77", order });
const customer = async (tenant = env.a, actor = owner) => {
  const email = `g-${randomUUID().slice(0, 8)}@haldenrowe.example`;
  const made = await s(actor, tenant).upsertContact({ displayName: "Guest", email }, randomUUID());
  return { contactId: made.result.contact.id, email };
};
const setE = (contactId: string, v: string) => env.setAddr(env.a, contactId, "normalized_email", v);
const clearE = (contactId: string) => env.service((tx) => tx.query(
  "UPDATE crm_contacts SET normalized_email=NULL, e164_phone=$3 WHERE tenant_id=$1 AND id=$2", [env.a, contactId, `+1555555${phone += 1}`]));
const draft = (contactId: string, key: string = randomUUID(), orderNumber = "#1001") => s().draftOrderReply({ contactId, orderNumber }, key);
const replyOf = (id: string) => env.one<{ status: string; subject: string; body: string; drafted_by: string; contact_id: string }>(
  "SELECT status, subject, body, drafted_by, contact_id FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [env.a, id]);
const proposals = (id: string) => env.rows<{ id: string; status: string; destination: string; requested_by: string }>(
  "SELECT id, status, payload->>'destination' AS destination, requested_by FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY requested_at",
  [env.a, id]);
const counts = async () =>
  [await env.count("SELECT 1 FROM inbox_replies"), await env.count("SELECT 1 FROM approvals"), await env.count("SELECT 1 FROM actions")];
const approve = (id: string, key: string = randomUUID(), body = {}) => s(owner).approveReply(id, body, key);
const worker = () => makeDeliveryWorker(env, provider, { settle: true, report: () => undefined });
/** The first of an approval's two steps, as when the process stopped before the send. */
const approveOnly = (approvalId: string, by = owner) =>
  memberDispatch(env.deps(extra()), { tenantId: env.a, actorId: by })(mkCmd(env.a, "approval.approve", "approval", approvalId, { approvalId }));
const LOCKED = { reason: "order_reply_address" };
/** What the thread says about each reply. The field is left out, not false, for a reply that is no order reply. */
const entriesOf = async (contactId: string) => (await s(owner).getThread(`c_${contactId}`)).entries.flatMap((e) =>
  e.type === "reply" ? [{ id: e.reply.id, reason: e.reply.deliveryReason, locked: "addressLocked" in e ? e.addressLocked : "left out" }] : []);

beforeAll(async () => {
  env = await createTestEnv(START);
  const member = await env.addMember(env.a, "owner");
  [owner, staff, connId] = [member.userId, (await env.addMember(env.a, "staff")).userId, randomUUID()];
  await env.service((tx) => tx.query(
    `INSERT INTO connections (tenant_id,id,tier,toolkit,external_account_id,account_domain,account_label,status,connected_by,
       last_checked_at,created_at,updated_at) VALUES ($1,$2,'native','shopify','gid://shopify/Shop/1','one.myshopify.com','One','active',$3,$4,$4,$4)`,
    [env.a, connId, member.memberId, env.clock.now()]));
  const { revision } = await s(owner).getBusiness();
  await s(owner).updateBusiness({ expectedRevision: revision, changes: { displayName: "Halden & Rowe", timeZone: "America/New_York" } }, randomUUID());
  await env.credit(env.a, 1_000);
}, 120_000);
afterAll(async () => { await env?.close(); });
beforeEach(async () => {
  env.setNow(START); provider = createFakeProvider({ clock: env.clock });
  [asked, charged, limited, during, answer] = [[], [], false, null, matched()];
  await env.service((tx) => tx.query("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [env.clock.now()]));
});

describe("drafting an order reply (C-33)", () => {
  it("drafts a matched reply with its proposal for the matched address, keeps the order out of the records, and an owner sends it", async () => {
    const { contactId, email } = await customer(), out = (await draft(contactId)).result;
    expect(asked).toEqual([{ tenantId: env.a, orderNumber: "1001", replyEmail: email }]);
    expect(charged).toEqual([`conn-minute:${env.a}`, `conn-day:${env.a}`]);
    expect(out).toEqual({ replyId: out.replyId, approvalId: out.approvalId, matched: true, connectionId: connId, orderId: "77" });
    expect(await replyOf(out.replyId)).toEqual({ status: "draft", subject: "About your order", contact_id: contactId, drafted_by: staff,
      body: "Hello,\n\nHere is what we have for your order #1001, placed on November 19, 2026.\n\n"
        + "Shipment 1: on its way.\nRoyal Mail, tracking number AB123\nTrack it: https://track.example.com/AB123\n\nHalden & Rowe" });
    expect(await proposals(out.replyId)).toEqual([{ id: out.approvalId, status: "pending", destination: email, requested_by: staff }]);

    const action = await env.one("SELECT payload, result FROM actions WHERE tenant_id=$1 AND action_type=$2 AND target->>'id'=$3",
      [env.a, ORDER_REPLY_DRAFT_ACTION, out.replyId]);
    const event = await env.one("SELECT event_type, payload FROM outbox WHERE tenant_id=$1 AND payload->>'replyId'=$2", [env.a, out.replyId]);
    expect(action.payload).toEqual({ replyId: out.replyId, contactId, orderNumber: "1001" });
    expect(event).toEqual({ event_type: ORDER_REPLY_DRAFT_ACTION, payload: { replyId: out.replyId, approvalId: out.approvalId, contactId, matched: true } });
    expect(JSON.stringify([action, event])).not.toMatch(/@|AB123|Royal|November|shipped/);

    expect((await approve(out.replyId)).result.status).toBe("approved");
    env.advance(60_000);
    await worker().runOnce();
    expect(provider.delivered.map((d) => d.request)).toMatchObject([{ channel: "email", to: email, subject: "About your order" }]);
  });

  it("answers every unmatched lookup with one fixed text that names no order", async () => {
    answer = { outcome: "not_matched" };
    const one = await customer(), two = await customer();
    const a = (await draft(one.contactId)).result, b = (await draft(two.contactId, randomUUID(), "9999")).result;
    expect([a, b]).toMatchObject(Array(2).fill({ matched: false, connectionId: null, orderId: null }));
    const ra = await replyOf(a.replyId), rb = await replyOf(b.replyId);
    expect([ra.subject, ra.body]).toEqual([rb.subject, rb.body]);
    // Word for word as C-33 has it.
    expect([ra.subject, ra.body]).toEqual(["About your order", "Hello,\n\nWe could not match that order number to this email address, so we cannot"
      + " share any order details here. Please check the number in your order confirmation, and write to us from the email address you used to place"
      + " the order.\n\nHalden & Rowe"]);
  });

  it("replays the first draft for the same key without asking again, and refuses the key for another order", async () => {
    const { contactId } = await customer(), key = randomUUID(), first = await draft(contactId, key), before = await counts();
    answer = { outcome: "not_matched" };
    expect(await draft(contactId, key)).toEqual(first);
    await expectErr(draft(contactId, key, "1002"), "IdempotencyConflict");
    expect([asked.length, charged.length, await counts()]).toEqual([1, 2, before]);
    // Two calls at once with one key make one draft.
    answer = matched();
    const k2 = randomUUID(), both = await Promise.all([draft(contactId, k2), draft(contactId, k2)]);
    expect([both[0], (await counts())[0]]).toEqual([both[1], before[0]! + 1]);
  });

  it("writes one draft for two calls with the same key at once, although both may ask", async () => {
    const { contactId } = await customer(), key = randomUUID(), before = await counts();
    let other: Promise<unknown> | null = null;
    // The second call comes while the store is answering the first, and is done before it.
    during = async () => { during = null; other = draft(contactId, key); await other; };
    const first = await draft(contactId, key);
    expect([await other, asked.length, charged.length]).toEqual([first, 2, 4]);
    expect(await counts()).toEqual(before.map((n) => n + 1));
  });

  it("writes nothing when the store cannot answer, and says which it was", async () => {
    const { contactId } = await customer(), before = await counts();
    for (const [outcome, reason] of [["not_connected", "store_not_connected"], ["needs_reconnect", "store_needs_reconnect"],
      ["permission_denied", "order_access_denied"]] as const) {
      answer = { outcome };
      await expectErr(draft(contactId), "Conflict", { reason });
    }
    answer = { outcome: "off" };
    await expectErr(draft(contactId), "NotFound");
    const failures: [ShopifyOrderLookupResponse | Error, string][] = [[{ outcome: "rate_limited" }, "rate_limited"], [{ outcome: "busy" }, "unavailable"],
      [{ outcome: "unavailable" }, "unavailable"], [new ConnectorUnavailable("status"), "unavailable"]];
    for (const [a, kind] of failures) {
      answer = a;
      await expect(draft(contactId)).rejects.toMatchObject({ name: "ConnectionsRefused", kind });
    }
    limited = true; asked = [];
    await expect(draft(contactId)).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: 9 });
    expect([asked, await counts()]).toEqual([[], before]);
  });

  it("asks nobody for a customer without an email, another tenant's customer, an outsider or a hub without the store port", async () => {
    const { contactId } = await customer(), other = await env.addMember(env.b, "owner"), theirs = await customer(env.b, other.userId);
    await expectErr(draft(theirs.contactId), "TenantDenied");
    await expectErr(s(other.userId).draftOrderReply({ contactId, orderNumber: "1" }, randomUUID()), "TenantDenied");
    await expectErr(env.session(env.a, staff).draftOrderReply({ contactId, orderNumber: "1" }, randomUUID()), "NotFound");
    await expectErr(draft(contactId, randomUUID(), "1 OR 2"), "ValidationFailed");
    await clearE(contactId);
    await expectErr(draft(contactId), "Conflict", { reason: "no_email" });
    expect([asked, charged]).toEqual([[], []]);
  });

  it("answers 404 when switched off or without the store port, even with the limit used up: it charges nothing and asks nobody", async () => {
    const { contactId } = await customer(), key = randomUUID(), first = await draft(contactId, key), before = await counts();
    limited = true; asked = []; charged = [];
    const { orderReplies: _, ...unset } = extra().connections!, { shopify: _s, ...noStore } = extra().connections!;
    for (const connections of [{ ...unset, orderReplies: false }, unset, noStore]) {
      const session = env.session(env.a, staff, { connections });
      await expectErr(session.draftOrderReply({ contactId, orderNumber: "1001" }, randomUUID()), "NotFound");
      // A repeated key still gets its first answer.
      expect(await session.draftOrderReply({ contactId, orderNumber: "#1001" }, key)).toEqual(first);
    }
    expect([asked, charged, await counts()]).toEqual([[], [], before]);
  });

  it("reads no store for a business whose plan is read-only, but still answers a repeated key", async () => {
    const { contactId } = await customer(), key = randomUUID(), first = await draft(contactId, key);
    asked = []; charged = [];
    await env.service((tx) => tx.query("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) "
      + "VALUES ($1,'pro','month','canceled',$2,$2,$2)", [env.a, new Date(env.clock.now().getTime() - 1000)]));
    try {
      await expectErr(draft(contactId), "Conflict", { reason: "plan_read_only" });
      expect([await draft(contactId, key), asked, charged]).toEqual([first, [], []]);
    } finally { await env.service((tx) => tx.query("UPDATE tenant_plans SET read_only_after=NULL WHERE tenant_id=$1", [env.a])); }
  });

  it("writes nothing when the address or the connection changed during the lookup, or without a lookup at all", async () => {
    const { contactId } = await customer(), before = await counts();
    during = () => setE(contactId, `new-${randomUUID()}@haldenrowe.example`);
    await expectErr(draft(contactId), "Conflict", { reason: "concurrent_update" });
    const status = (v: string) => env.service((tx) => tx.query(
      "UPDATE connections SET status=$2::connection_status, reauthorize_reason=CASE WHEN $2::text='reauthorize' THEN 'auth_error'::connection_reauthorize_reason END WHERE id=$1", [connId, v]));
    during = () => status("reauthorize");
    try { await expectErr(draft(contactId), "Conflict", { reason: "store_not_connected" }); } finally { await status("active"); }
    // Anything that happened to the connection counts, a privacy request included (C-34), and so does an answer about another one.
    during = () => env.service((tx) => tx.query("UPDATE connections SET updated_at=updated_at + interval '1 microsecond' WHERE id=$1", [connId]));
    await expectErr(draft(contactId), "Conflict", { reason: "concurrent_update" });
    during = null; answer = { ...matched(), connectionId: randomUUID() } as typeof answer;
    await expectErr(draft(contactId), "Conflict", { reason: "store_not_connected" });
    answer = matched();
    const id = randomUUID(), payload = { replyId: id, contactId, orderNumber: "1001" };
    await expectErr(memberDispatch(env.deps(extra()), { tenantId: env.a, actorId: owner })(
      mkCmd(env.a, ORDER_REPLY_DRAFT_ACTION, "inbox_reply", id, payload)), "ValidationFailed");
    await expectErr(s(owner).requestApproval({
      action: { actionType: ORDER_REPLY_DRAFT_ACTION, target: { type: "inbox_reply", id }, payload }, summary: "x" }, randomUUID()), "ValidationFailed");
    expect(await counts()).toEqual(before);
  });
});

describe("a draft and its neighbours (C-33)", () => {
  it("waits for a change of the customer or the store that is being saved, and is then refused", async () => {
    const { contactId } = await customer(), before = await counts();
    const status = (v: string) => ["UPDATE connections SET status=$2::connection_status, reauthorize_reason=CASE WHEN $2::text='reauthorize'"
      + " THEN 'auth_error'::connection_reauthorize_reason END WHERE id=$1", [connId, v]] as const;
    for (const [sql, params, reason] of [
      ["UPDATE crm_contacts SET normalized_email=$2 WHERE id=$1", [contactId, `new-${randomUUID()}@haldenrowe.example`], "concurrent_update"],
      [...status("reauthorize"), "store_not_connected"]] as const) {
      let saved = false;
      let opened = () => {};
      const open = new Promise<void>((r) => { opened = r; });
      const saving = env.service(async (tx) => {
        await tx.query(sql, [...params]); opened();
        // Until the draft is waiting on this row, or for good if it never does.
        const blocked = "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid)) > 0";
        for (let i = 0; i < 100 && (await env.count(blocked)) === 0; i += 1)
          await new Promise((r) => { setTimeout(r, 20); });
        saved = true;
      });
      await open;
      await expectErr(draft(contactId), "Conflict", { reason });
      expect(saved).toBe(true);
      await saving;
    }
    await env.service((tx) => tx.query(...(status("active") as unknown as [string, unknown[]])));
    expect(await counts()).toEqual(before);
  });
});

describe("the address lock (C-33, A-16)", () => {
  const drafted = async () => {
    const c = await customer(), out = (await draft(c.contactId)).result;
    return { ...c, ...out, next: `moved-${randomUUID()}@haldenrowe.example` };
  };

  it("refuses to approve for a changed address, writes nothing, and works again when the address is back", async () => {
    const m = await drafted(), before = await counts();
    await setE(m.contactId, m.next);
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    await expectErr(approve(m.replyId, randomUUID(), { destination: m.next }), "Conflict", LOCKED);
    await clearE(m.contactId);
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    expect(await counts()).toEqual(before);
    await setE(m.contactId, m.email);
    expect((await approve(m.replyId)).result.status).toBe("approved");
  });

  it("holds after the first proposal was withdrawn or expired, and against a proposal made by hand", async () => {
    const m = await drafted();
    await s().revokeApproval(m.approvalId, {}, randomUUID());
    await setE(m.contactId, m.next);
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    await expectErr(s(owner).requestApproval({ action: { actionType: "inbox.reply.send", target: { type: "inbox_reply", id: m.replyId },
      payload: { replyId: m.replyId } }, summary: "Send" }, randomUUID()), "Conflict", LOCKED);
    expect(await proposals(m.replyId)).toHaveLength(1);

    const late = await drafted();
    env.advance(8 * 86_400_000);
    await setE(late.contactId, late.next);
    await expectErr(approve(late.replyId), "Conflict", LOCKED);
    // Back at the matched address an expired proposal is made again for it, as for any reply.
    await setE(late.contactId, late.email);
    expect((await approve(late.replyId)).result.status).toBe("approved");
    expect((await proposals(late.replyId)).map((p) => p.destination)).toEqual([late.email, late.email]);
  });

  it("finishes a call that stopped between its own proposal and the approval: there is only one address it can have meant", async () => {
    const m = await drafted(), key = randomUUID(), db = env.database.db;
    await s().revokeApproval(m.approvalId, {}, randomUUID());
    const dies = { ...db, tenant: async (...a: Parameters<typeof db.tenant>) => {
      if ((await proposals(m.replyId)).some((p) => p.status === "pending")) throw new Error("connection lost");
      return db.tenant(...a);
    } } as typeof db;
    await expect(createSession({ ...env.deps(extra()), db: dies }, { tenantId: env.a, actorId: owner }).approveReply(m.replyId, {}, key))
      .rejects.toThrow("connection lost");
    expect((await approve(m.replyId, key)).result.status).toBe("approved");
    expect((await proposals(m.replyId)).map((p) => [p.status, p.destination]).sort()).toEqual([["approved", m.email], ["revoked", m.email]]);
  });

  it("refuses a changed address in the approvals list before anything is marked approved, and proposes nothing instead", async () => {
    const m = await drafted(), before = await counts();
    const byId = (key: string = randomUUID()) => s(owner).approveApproval(m.approvalId, {}, key);
    await setE(m.contactId, m.next);
    await expectErr(byId(), "Conflict", LOCKED);
    await clearE(m.contactId);
    await expectErr(byId(), "Conflict", LOCKED);
    expect([await counts(), await proposals(m.replyId)]).toEqual([before,
      [{ id: m.approvalId, status: "pending", destination: m.email, requested_by: staff }]]);
    await setE(m.contactId, m.email);
    await byId();
    expect((await replyOf(m.replyId)).status).toBe("approved");
  });

  it("refuses the send itself on both approve routes when the address changes between the approval and the send", async () => {
    const m = await drafted();
    await approveOnly(m.approvalId);
    await setE(m.contactId, m.next);
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    await expectErr(s(owner).approveApproval(m.approvalId, {}, randomUUID()), "Conflict", LOCKED);
    expect([(await replyOf(m.replyId)).status, (await proposals(m.replyId)).map((p) => p.status)]).toEqual(["draft", ["approved"]]);
    expect(await env.count("SELECT 1 FROM outbox WHERE event_type='message.send_requested' AND payload->>'messageId'=$1", [m.replyId])).toBe(0);
  });

  it("never reaches a new address that is saved while an approval or a send is being saved, on both approve routes", async () => {
    type M = Awaited<ReturnType<typeof drafted>>;
    /** Saves a new address while the step stands at a statement. The step holds nothing that the change would wait for. */
    const movedAt = async (m: M, at: RegExp, run: (as: ReturnType<typeof s>) => Promise<unknown>) => {
      const hold = makeGate(env, at);
      const done = run(env.session(env.a, owner, { ...extra(), db: hold.db })).then(() => "done", (e: { details: unknown }) => e.details);
      await hold.reached;
      await setE(m.contactId, m.next);
      hold.open();
      return done;
    };
    const queued = (id: string) => env.rows<{ to: string }>(
      "SELECT payload->>'destination' AS to FROM outbox WHERE event_type='message.send_requested' AND payload->>'messageId'=$1", [id]);
    for (const route of [(m: M) => (as: ReturnType<typeof s>) => as.approveReply(m.replyId, {}, randomUUID()),
      (m: M) => (as: ReturnType<typeof s>) => as.approveApproval(m.approvalId, {}, randomUUID())]) {
      // During the approval: it is recorded, and the send that follows refuses.
      const early = await drafted();
      expect(await movedAt(early, /record_action_and_event/, route(early))).toEqual(LOCKED);
      expect([(await replyOf(early.replyId)).status, (await proposals(early.replyId)).map((p) => p.status), await queued(early.replyId)])
        .toEqual(["draft", ["approved"], []]);
      // During the send, after it read the address: it is queued for the matched address, and the worker sends it nowhere.
      const late = await drafted();
      expect(await movedAt(late, /UPDATE inbox_replies SET status='approved'/, route(late))).toBe("done");
      expect(await queued(late.replyId)).toEqual([{ to: late.email }]);
      env.advance(60_000);
      await worker().runOnce();
      expect([(await replyOf(late.replyId)).status, provider.calls.length]).toEqual(["failed", 0]);
      expect(await entriesOf(late.contactId)).toEqual([{ id: late.replyId, reason: "destination_changed", locked: true }]);
    }
  });

  it("sends nothing more to either address once an attempt had an unknown outcome and the address changed", async () => {
    for (const [lookup, ends, status] of [[true, "destination_changed", "failed"], [false, "outcome_unknown", "approved"]] as const) {
      provider = createFakeProvider({ clock: env.clock, lookup });
      provider.queue("timeout");
      const m = await drafted();
      await approve(m.replyId);
      await worker().runOnce();
      await setE(m.contactId, m.next);
      for (let i = 0; i < 3; i += 1) { env.advance(3_600_000); await worker().runOnce(); }
      expect(provider.calls.map((c) => c.to)).toEqual([m.email]);
      expect((await env.one("SELECT final_reason FROM message_deliveries WHERE message_id=$1", [m.replyId])).final_reason).toBe(ends);
      expect((await replyOf(m.replyId)).status).toBe(status);
    }
  });

  it("answers a repeated approval as the first time, whatever the address is by then", async () => {
    const m = await drafted(), key = randomUUID(), first = await approve(m.replyId, key);
    await setE(m.contactId, m.next);
    expect([await approve(m.replyId, key), first.result.status]).toEqual([first, "approved"]);
  });

  it("says what stands in the way first: a sent or discarded reply, or another owner's approval", async () => {
    const [sent, gone, taken] = [await drafted(), await drafted(), await drafted()];
    await approve(sent.replyId);
    await s().discardReply(gone.replyId, {}, randomUUID());
    const second = (await env.addMember(env.a, "owner")).userId;
    await approveOnly(taken.approvalId, second);
    for (const m of [sent, gone, taken]) await setE(m.contactId, m.next);
    await expectErr(approve(sent.replyId), "Conflict", { reason: "not_draft", status: "approved" });
    await expectErr(approve(gone.replyId), "Conflict", { reason: "not_draft", status: "discarded" });
    await expectErr(approve(taken.replyId), "Conflict", { reason: "approved_by_other", approvedBy: second });
  });

  it("never copies the text to a new address after a stopped delivery", async () => {
    const m = await drafted();
    await approve(m.replyId);
    await setE(m.contactId, m.next);
    env.advance(60_000);
    await worker().runOnce();
    expect([(await replyOf(m.replyId)).status, provider.calls.length]).toEqual(["failed", 0]);
    expect(await entriesOf(m.contactId)).toEqual([{ id: m.replyId, reason: "destination_changed", locked: true }]);
    const before = await counts();
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    await setE(m.contactId, m.email);
    await expectErr(approve(m.replyId), "Conflict", LOCKED);
    expect(await counts()).toEqual(before);
  });

  it("leaves an unmatched reply under the ordinary rule: proposed again for the new address", async () => {
    answer = { outcome: "not_matched" };
    const m = await drafted();
    await setE(m.contactId, m.next);
    const err = await catchActionError(approve(m.replyId));
    expect(err.details).toMatchObject({ reason: "destination_changed", destination: m.next });
    expect(await entriesOf(m.contactId)).toEqual([{ id: m.replyId, reason: null, locked: "left out" }]);
    expect((await approve(m.replyId)).result.status).toBe("approved");
  });
});

describe("the fixed text (C-33)", () => {
  it("words every progress and shipment status, a cancelled order, the business's own date and an odd time zone", () => {
    const words = (o: Partial<OrderStatus>, zone: string | null = null) => orderReplyBody({ ...ORDER, shipments: [], ...o }, "Halden  &\nRowe", zone);
    const head = "Hello,\n\nHere is what we have for your order #1001, placed on November 20, 2026.", close = "\n\nHalden & Rowe";
    // Alone, and beside a shipment: then it is only about the rest, so "it has shipped" never stands above a parcel still being prepared.
    const progress: Record<OrderStatus["progress"], [string, string | null]> = {
      not_shipped: ["It has not shipped yet.", "Part of it has not shipped yet."],
      preparing: ["We are getting it ready to ship.", "Part of it is not ready to ship yet."],
      part_shipped: ["Part of it has shipped.", "Part of it has not shipped yet."], shipped: ["It has shipped.", null],
      on_hold: ["It is on hold for now.", "Part of it is on hold for now."],
      scheduled: ["It is scheduled to ship later.", "Part of it is scheduled to ship later."],
      no_shipping_needed: ["Nothing in it needs to be shipped.", null], unknown: ["We cannot see a shipping status for it here.", null],
    };
    const label = { status: "preparing" as const, parcels: [] };
    for (const [p, [alone, beside]] of Object.entries(progress) as [OrderStatus["progress"], [string, string | null]][]) {
      expect(words({ progress: p }), p).toBe(`${head}\n\n${alone}${close}`);
      expect(words({ progress: p, shipments: [label] }), p).toBe(`${head}${beside === null ? "" : `\n\n${beside}`}\n\nShipment 1: being prepared.${close}`);
    }
    expect([words({ cancelled: true, progress: "not_shipped" }), words({ cancelled: true, shipments: [label] })])
      .toEqual([`${head}\n\nThis order was cancelled.${close}`, `${head}\n\nThis order was cancelled.\n\nShipment 1: being prepared.${close}`]);
    expect([words({}, "America/New_York").includes("November 19, 2026"), words({}, "Not/AZone").includes("November 20, 2026")]).toEqual([true, true]);

    const statuses: Record<OrderStatus["shipments"][number]["status"], string> = {
      preparing: "being prepared", shipped: "shipped", in_transit: "on its way", out_for_delivery: "out for delivery",
      ready_for_pickup: "ready for you to pick up", picked_up: "picked up", delivery_attempted: "the carrier tried to deliver it",
      delayed: "delayed", delivered: "delivered", problem: "the carrier reports a problem", unknown: "status not available",
    };
    const all = orderReplyBody({ ...ORDER, shipments: Object.keys(statuses).map((status) => ({ status: status as never, parcels: [] })) }, "", null);
    expect([all.match(/(?<=^Shipment \d+: ).+(?=\.$)/gm), all.endsWith("\n\nThe team")]).toEqual([Object.values(statuses), true]);
    const none = { carrier: null, trackingNumber: null, trackingUrl: null };
    expect(words({ shipments: [{ status: "shipped", parcels: [{ ...none, carrier: "Royal Mail" }, { ...none, trackingNumber: "AB1" },
      { ...none, trackingUrl: "https://track.example.com/1" }] }] }))
      .toBe(`${head}\n\nShipment 1: shipped.\n\nParcel 1:\nRoyal Mail\n\nParcel 2:\ntracking number AB1\n\nParcel 3:\nTrack it: https://track.example.com/1${close}`);
    // The link of one parcel never stands under the number of another. A parcel that we know nothing about has no number of its own.
    const two = [{ carrier: "Royal Mail", trackingNumber: "AB1", trackingUrl: null }, none, { ...none, trackingNumber: "AB2", trackingUrl: "https://track.example.com/2" }];
    expect(words({ shipments: [{ status: "shipped", parcels: two }, { status: "delivered", parcels: [none, two[0]!] }] }))
      .toBe(`${head}\n\nShipment 1: shipped.\n\nParcel 1:\nRoyal Mail, tracking number AB1\n\nParcel 2:\ntracking number AB2\nTrack it: https://track.example.com/2`
        + `\n\nShipment 2: delivered.\nRoyal Mail, tracking number AB1${close}`);
  });

  const MORE = "There may be more to this order than this email shows. Write to us if something is missing.";
  it("stays within a reply's length, leaves out whole shipments and says so", () => {
    const parcel = { carrier: "C".repeat(60), trackingNumber: "9".repeat(60), trackingUrl: `https://track.example.com/${"a".repeat(470)}` };
    const body = orderReplyBody({ ...ORDER, shipments: Array.from({ length: 10 }, () => ({ status: "shipped" as const, parcels: Array(5).fill(parcel) })) },
      "B".repeat(300), null);
    const links = body.match(/https:\S+/g) ?? [];
    expect([body.length <= 5000, links.length > 0, links.length % 5, links.every((l) => l === parcel.trackingUrl), body.includes(MORE)])
      .toEqual([true, true, 0, true, true]);
    expect(orderReplyBody({ ...ORDER, truncated: true }, "B", null)).toContain(MORE);
    expect(orderReplyBody(ORDER, "B", null)).not.toContain(MORE);
  });
});
