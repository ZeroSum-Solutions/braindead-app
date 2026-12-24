// M3 seam (I-6, D-6, A-10, A-16): Inbox reply through real approval records and delivery worker.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeProvider, createSession, createUnsubscribeSession, settleReplyDelivery, type FakeProvider } from "../src/index.js";
import { afterFirstTenantTx, createTestEnv, makeDeliveryWorker, makeGate, SYNTH_UNSUB_SECRET, type TestEnv } from "./kit.js";

const START = Date.parse("2026-10-20T09:00:00.000Z");
let env: TestEnv, owner: string, staff: string, provider: FakeProvider;
const s = (actor = owner) => env.session(env.a, actor);
const worker = () => makeDeliveryWorker(env, provider, { workerId: "m3-seam", settle: true, report: () => undefined });
const customer = async () => {
  const email = `g-${randomUUID().slice(0, 8)}@haldenrowe.example`;
  return { contactId: (await s().upsertContact({ displayName: "Guest", email }, randomUUID())).result.contact.id, email };
};
const draftFor = (cid: string, body = "Your table is ready at 7.", actor = staff) =>
  s(actor).draftReply({ contactId: cid, subject: "Your booking", body }, randomUUID());
const approved = async (cid: string, body = "Your table is ready at 7.") => {
  const d = await draftFor(cid, body);
  expect((await s().approveReply(d.result.id, {}, randomUUID())).result.status).toBe("approved");
  const ap = await env.one<{ id: string }>(
    "SELECT id FROM approvals WHERE tenant_id=$1 AND target_type='inbox_reply' AND target_id=$2 AND status='approved'",
    [env.a, d.result.id]);
  return { replyId: d.result.id, approvalId: ap.id };
};
const pendId = async (id: string) => (await env.one<{ id: string }>(
  "SELECT id FROM approvals WHERE tenant_id=$1 AND target_id=$2 AND status='pending'", [env.a, id])).id;
const revokePend = async (id: string) => s().revokeApproval(await pendId(id), {}, randomUUID());
const setE = (c: string, v: string | null) => env.setAddr(env.a, c, "normalized_email", v);
const reply = (id: string) => env.one<{ status: string; settled_at: Date | null }>(
  "SELECT status, settled_at FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [env.a, id]);
const deliv = async (id: string) => (await env.rows<{ status: string; final_reason: string | null; attempts: number }>(
  "SELECT status, final_reason, attempts FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2", [env.a, id]))[0];
const bal = async () => Number((await env.one<{ balance: string }>("SELECT balance FROM wallets WHERE tenant_id=$1", [env.a])).balance);
const apErr = (id: string, body: Record<string, unknown> = {}, key = randomUUID(), db = env.database.db, actor = owner) =>
  createSession({ ...env.deps(), db }, { tenantId: env.a, actorId: actor }).approveReply(id, body, key)
    .then(() => null, (e: unknown) => e as { code: string; details: Record<string, unknown> });

beforeAll(async () => {
  env = await createTestEnv("2026-10-20T09:00:00.000Z");
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
  await env.credit(env.a, 1_000);
});
afterAll(async () => { await env?.close(); });
beforeEach(async () => {
  env.setNow(START);
  provider = createFakeProvider({ clock: env.clock });
  await env.service((tx) => tx.query("UPDATE outbox SET processed_at=$1 WHERE processed_at IS NULL", [env.clock.now()]));
});

describe("Inbox reply through the delivery worker", () => {
  it("sends once, charges once, settles sent, ignores rerun and cross-tenant settle", async () => {
    const { contactId, email } = await customer(), { replyId } = await approved(contactId), before = await bal();
    await env.service((tx) => settleReplyDelivery(tx, env.b, replyId, "sent", env.clock.now()));
    expect(await reply(replyId)).toEqual({ status: "approved", settled_at: null });
    env.advance(60_000);
    expect(await worker().runOnce()).toMatchObject({ ingested: 1, invalid: 0, claimed: 1, results: [{ outcome: "sent" }] });
    expect(provider.delivered[0]!.request).toMatchObject({ channel: "email", to: email, subject: "Your booking", tenantId: env.a });
    expect(await deliv(replyId)).toMatchObject({ status: "sent", final_reason: null, attempts: 1 });
    const settledAt = new Date(env.getNow());
    expect([await reply(replyId), await bal()]).toEqual([{ status: "sent", settled_at: settledAt }, before - 2]);
    env.advance(60_000);
    expect(await worker().runOnce()).toMatchObject({ ingested: 0, claimed: 0 });
    expect([provider.calls.length, await bal(), await reply(replyId)]).toEqual([1, before - 2, { status: "sent", settled_at: settledAt }]);
  });

  it.each([
    ["revoked", "approval_revoked", async (_c: string, a: string) => { await s().revokeApproval(a, { note: "Wrong" }, randomUUID()); }],
    ["expired", "approval_revoked", async () => { env.advance(10_080 * 60_000); }],
    ["consent_denied", "consent_denied", async (c: string) => {
      await env.service((tx) => tx.query("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) "
        + "VALUES ($1,$2,'email','denied','test',$3)", [env.a, c, env.clock.now()]));
    }],
    ["email cleared", "destination_changed", async (c: string) => {
      await env.service((tx) => tx.query("UPDATE crm_contacts SET normalized_email=NULL, e164_phone='+15555550199' "
        + "WHERE tenant_id=$1 AND id=$2", [env.a, c]));
    }],
    ["revoked+changed", "approval_revoked", async (c: string, a: string) => {
      await s().revokeApproval(a, { note: "No" }, randomUUID());
      await setE(c, "revoked-too@haldenrowe.example"); }],
  ])("blocks delivery (%s -> %s) without calling provider or charging", async (_l, reason, arrange) => {
    const { contactId } = await customer(), { replyId, approvalId } = await approved(contactId), before = await bal();
    await arrange(contactId, approvalId);
    await worker().runOnce();
    expect([provider.calls.length, await bal()]).toEqual([0, before]);
    expect(await deliv(replyId)).toMatchObject({ status: "blocked", final_reason: reason });
    expect(await reply(replyId)).toMatchObject({ status: "failed" });
  });

  it("honours unsubscribe, ignores phone move, enforces A-16/D-6 rev 6 address binding and recovery", async () => {
    const { contactId, email } = await customer(), first = await approved(contactId);
    await worker().runOnce();
    const token = /\/([^/>]+)>$/.exec(provider.delivered[0]!.request.headers["List-Unsubscribe"]!)![1]!;
    expect(await createUnsubscribeSession(env.deps(), { current: SYNTH_UNSUB_SECRET }).unsubscribe(token))
      .toMatchObject({ channel: "email", suppressed: true });
    expect(await env.rows("SELECT address, reason FROM suppressions WHERE tenant_id=$1 AND address=$2", [env.a, email]))
      .toEqual([{ address: email, reason: "unsubscribe" }]);
    const second = await approved(contactId, "More.");
    await worker().runOnce();
    expect([await deliv(second.replyId), await reply(first.replyId)])
      .toEqual([expect.objectContaining({ status: "blocked", final_reason: "suppressed" }), expect.objectContaining({ status: "sent" })]);

    const cp = await customer(), pm = await approved(cp.contactId);
    await env.setAddr(env.a, cp.contactId, "e164_phone", "+15555550142");
    await worker().runOnce();
    expect(await reply(pm.replyId)).toMatchObject({ status: "sent" });

    const cb = await customer(), dbind = await draftFor(cb.contactId, "See you at 7.");
    const pend = await env.one<{ id: string; payload: unknown }>(
      "SELECT id, payload FROM approvals WHERE tenant_id=$1 AND target_id=$2 AND status='pending'", [env.a, dbind.result.id]);
    const send = { contactId: cb.contactId, channel: "email", destination: cb.email, subject: "Your booking", body: "See you at 7." };
    expect([pend.payload, (await s().getApproval(pend.id)).send]).toEqual([{ replyId: dbind.result.id, destination: cb.email }, send]);
    expect((await s().listApprovals({ status: "pending" })).items.find((i) => i.id === pend.id)?.send).toEqual(send);
    expect((await s(staff).requestApproval({ action: { actionType: "inbox.reply.send", target: { type: "inbox_reply", id: dbind.result.id },
      payload: { replyId: dbind.result.id, destination: "attacker@evil.example" } }, summary: "Send" }, randomUUID())).result.payload)
      .toEqual({ replyId: dbind.result.id, destination: cb.email });

    const cOwn = await customer(), own = await draftFor(cOwn.contactId, "Mine.", owner);
    await s().approveReply(own.result.id, {}, randomUUID());
    await setE(cOwn.contactId, "owner-moved@haldenrowe.example");
    await worker().runOnce();
    expect(await deliv(own.result.id)).toMatchObject({ status: "blocked", final_reason: "destination_changed" });
    for (const [f, v, mv] of [["body", "Bad.", false], ["destination", "else@haldenrowe.example", true],
      ["destination", "forged@haldenrowe.example", false]] as const) {
      const c = await customer(), { replyId } = await approved(c.contactId);
      if (mv) await setE(c.contactId, v);
      await env.service((tx) => tx.query("UPDATE outbox SET payload=jsonb_set(payload, ARRAY[$3::text], to_jsonb($4::text)) "
        + "WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [env.a, replyId, f, v]));
      await worker().runOnce();
      expect(await deliv(replyId)).toMatchObject({ status: "blocked", final_reason: "approval_missing" });
    }
    const cm = await customer(), { replyId: rm } = await approved(cm.contactId);
    await setE(cm.contactId, "moved@haldenrowe.example");
    await worker().runOnce();
    expect(await deliv(rm)).toMatchObject({ status: "blocked", final_reason: "destination_changed", attempts: 0 });
    const k = randomUUID(), err = await apErr(rm, {}, k), copyId = err!.details.replyId as string;
    const o2 = (await env.addMember(env.a, "owner")).userId;
    for (const [key, act] of [[k, owner], [randomUUID(), owner], [randomUUID(), o2]] as const)
      expect(await apErr(rm, {}, key, env.database.db, act)).toMatchObject({ details: { reason: "destination_changed", replyId: copyId } });
    await s().approveReply(copyId, {}, randomUUID());
    await worker().runOnce();
    expect(await reply(copyId)).toMatchObject({ status: "sent" });
    const c2 = await customer(), d2 = await draftFor(c2.contactId), k2 = randomUUID();
    await setE(c2.contactId, "again@haldenrowe.example");
    const f2 = await apErr(d2.result.id, {}, k2);
    expect(await apErr(d2.result.id, {}, k2))
      .toMatchObject({ details: { reason: "destination_changed", approvalId: f2!.details.approvalId } });
    expect(await apErr((await draftFor(c2.contactId, "Other.")).result.id, {}, k2)).toMatchObject({ code: "IdempotencyConflict" });
    await s().approveReply(d2.result.id, {}, randomUUID());
    await worker().runOnce();
    expect(provider.delivered.at(-1)!.request).toMatchObject({ to: "again@haldenrowe.example" });
    const c3 = await customer(), d3 = await draftFor(c3.contactId);
    expect(await apErr(d3.result.id, { destination: "stale@haldenrowe.example" }))
      .toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: c3.email } });
    expect((await s().approveReply(d3.result.id, { destination: c3.email }, randomUUID())).result.status).toBe("approved");
    const c4 = await customer(), d4 = await draftFor(c4.contactId);
    await revokePend(d4.result.id);
    await setE(c4.contactId, "later@haldenrowe.example");
    expect(await apErr(d4.result.id)).toMatchObject({ code: "Conflict", details: { reason: "destination_changed",
      destination: "later@haldenrowe.example" } });
    const c5 = await customer(), d5 = await draftFor(c5.contactId), k5 = randomUUID();
    const e5 = await apErr(d5.result.id, {}, k5, afterFirstTenantTx(env, () => setE(c5.contactId, "race@h.test")));
    expect(e5).toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: "race@h.test" } });
    expect(await apErr(d5.result.id, {}, k5)).toMatchObject({ details: { reason: "destination_changed",
      approvalId: e5!.details.approvalId } });
    const c6 = await customer(), d6 = await draftFor(c6.contactId);
    await revokePend(d6.result.id);
    expect(await apErr(d6.result.id, { destination: c6.email }, randomUUID(),
      afterFirstTenantTx(env, () => setE(c6.contactId, "between@h.test"))))
      .toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: "between@h.test" } });
    const db = env.database.db, c7 = await customer(), d7 = await draftFor(c7.contactId), k7 = randomUUID();
    await setE(c7.contactId, "half@h.test");
    let n7 = 0;
    const fl7 = { ...db, tenant: async (t: string, w: Parameters<typeof db.tenant>[1], o?: Parameters<typeof db.tenant>[2]) =>
      (++n7 === 3 ? Promise.reject(new Error("connection lost")) : db.tenant(t, w, o)) } as typeof db;
    await expect(createSession({ ...env.deps(), db: fl7 }, { tenantId: env.a, actorId: owner }).approveReply(d7.result.id, {}, k7))
      .rejects.toThrow();
    expect(await apErr(d7.result.id, {}, k7)).toMatchObject({ details: { reason: "destination_changed", destination: "half@h.test" } });
    const c8 = await customer(), d8 = await draftFor(c8.contactId), k8 = randomUUID();
    let n8 = 0, failed8 = false;
    const fl8 = { ...db, tenant: async (t: string, w: Parameters<typeof db.tenant>[1], o?: Parameters<typeof db.tenant>[2]) => {
      n8 += 1;
      const rev = (await env.count("SELECT 1 FROM approvals WHERE tenant_id=$1 AND target_id=$2 AND status='revoked'",
        [env.a, d8.result.id])) > 0;
      if (rev && !failed8) { failed8 = true; throw new Error("connection lost"); }
      const out = await db.tenant(t, w, o);
      if (n8 === 1) await setE(c8.contactId, "after@h.test");
      return out;
    } } as typeof db;
    await expect(createSession({ ...env.deps(), db: fl8 }, { tenantId: env.a, actorId: owner }).approveReply(d8.result.id, {}, k8))
      .rejects.toThrow("connection lost");
    expect(await env.count("SELECT 1 FROM approvals WHERE tenant_id=$1 AND target_id=$2 AND status IN ('pending','approved')",
      [env.a, d8.result.id])).toBe(0);
    expect(await apErr(d8.result.id, {}, k8)).toMatchObject({ details: { reason: "destination_changed", destination: "after@h.test" } });
    const c9 = await customer(), d9 = await draftFor(c9.contactId);
    expect(await apErr(d9.result.id, {}, randomUUID(), afterFirstTenantTx(env, () => env.service((tx) => tx.query(
      "UPDATE crm_contacts SET normalized_email=NULL, e164_phone='+15555550143' WHERE tenant_id=$1 AND id=$2", [env.a, c9.contactId])))))
      .toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: null } });
  });

  const asks = (id: string) => env.rows<{ status: string }>("SELECT status FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY status", [env.a, id]);
  /** A draft without an open request. */
  const open = async () => { const c = await customer(), id = (await draftFor(c.contactId)).result.id; await revokePend(id); env.advance(1_000); return { ...c, id }; };
  it("never approves an address on a retry that no answer has shown (A-16)", async () => {
    // The address changes just before the call asks for the send, and the answer that says so is lost.
    for (const named of [false, true]) {
      const c = await open(), to = `lost-${c.email}`, k = randomUUID(), body = named ? { destination: c.email } : {};
      const first = await apErr(c.id, body, k, afterFirstTenantTx(env, () => setE(c.contactId, to)));
      expect(first).toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: to } });
      expect((await apErr(c.id, body, k))!.details).toEqual(first!.details);
      expect([await asks(c.id), (await reply(c.id)).status]).toEqual([[{ status: "pending" }, { status: "revoked" }], "draft"]);
      // The key stays with this reply, also when another one goes to the same address and the call names it.
      const next = (await draftFor(c.contactId, "Other.")).result.id;
      for (const b of [body, { destination: to }]) expect(await apErr(next, b, k)).toMatchObject({ code: "IdempotencyConflict" });
      // Naming the new address says that the owner saw it, also with the same key.
      const done = await s().approveReply(c.id, { destination: to }, k);
      expect(done.result.status).toBe("approved");
      expect(await s().approveReply(c.id, { destination: to }, k)).toEqual(done);
      await worker().runOnce();
      expect(provider.delivered.at(-1)!.request).toMatchObject({ to });
    }
    // The call dies between asking and approving. Its retry cannot tell the two apart, so it goes on only for a named address.
    for (const named of [false, true]) {
      const c = await open(), k = randomUUID(), body = named ? { destination: c.email } : {}, db = env.database.db;
      const dies = { ...db, tenant: async (...a: Parameters<typeof db.tenant>) => {
        if ((await asks(c.id)).some((r) => r.status === "pending")) throw new Error("connection lost");
        return db.tenant(...a);
      } } as typeof db;
      expect(await apErr(c.id, body, k, dies)).toMatchObject({ message: "connection lost" });
      const again = await apErr(c.id, body, k);
      if (named) expect(again).toBeNull();
      else expect(again).toMatchObject({ details: { reason: "destination_changed", destination: c.email, approvalId: await pendId(c.id) } });
      expect((await reply(c.id)).status).toBe(named ? "approved" : "draft");
    }
    // A finished call replays, with or without the address.
    const c = await open(), k = randomUUID(), done = await s().approveReply(c.id, {}, k);
    expect(await s().approveReply(c.id, {}, k)).toEqual(done);
    // A key that drafted the reply is refused as used, not answered as a changed address.
    const own = randomUUID(), mine = (await s().draftReply({ contactId: c.contactId, subject: "Hi", body: "Hello." }, own)).result.id;
    expect(await apErr(mine, {}, own)).toMatchObject({ code: "IdempotencyConflict" });
  });

  it.each([
    ["the open request", /AND expires_at > \$4/],
    ["the last request", /target_id=\$3\s+ORDER BY requested_at DESC/],
    ["the request of this key", /NOT EXISTS \(SELECT 1 FROM actions y/],
    ["nothing more", /pg_advisory_xact_lock/],
  ])("sees what a call with the same key asked for just before it reads %s (A-16)", async (_l, at) => {
    const c = await open(), to = `both-${c.email}`, k = randomUUID(), gate = makeGate(env, at);
    let second: ReturnType<typeof apErr> | undefined;
    // The first call has read the old address when it changes. The second one starts at the new address and waits at the
    // gate, until the first one has asked for the new address and refused it.
    const first = await apErr(c.id, {}, k, afterFirstTenantTx(env, async () => {
      await setE(c.contactId, to);
      second = apErr(c.id, {}, k, gate.db);
      await gate.reached;
    }));
    gate.open();
    const moved = { code: "Conflict", details: { reason: "destination_changed", destination: to } };
    expect(first).toMatchObject(moved);
    expect(await second).toMatchObject(moved);
    expect((await reply(c.id)).status).toBe("draft");
  });

  it.each([
    ["an open request for the old address", true, [/AND expires_at > \$4/, /action_type='approval\.revoke'/, /pg_advisory_xact_lock/]],
    ["only a previous one", false,
      [/AND expires_at > \$4/, /target_id=\$3\s+ORDER BY requested_at DESC/, /action_type='approval\.revoke'/, /pg_advisory_xact_lock/]],
  ] as const)("sees the request that a call with the same key moved to the new address, with %s (A-16)", async (_l, asked, gates) => {
    for (const at of gates) {
      const c = await open(), to = `move-${c.email}`, k = randomUUID(), gate = makeGate(env, at);
      const id = asked ? (await draftFor(c.contactId, "Open.")).result.id : c.id;
      env.advance(1_000);
      await setE(c.contactId, to);
      const second = apErr(id, {}, k, gate.db);
      await gate.reached;
      const first = await apErr(id, {}, k);
      gate.open();
      expect(first, String(at)).toMatchObject({ code: "Conflict", details: { reason: "destination_changed", destination: to } });
      expect((await second)?.details, String(at)).toEqual(first!.details);
      expect([await asks(id), (await reply(id)).status], String(at)).toEqual([[{ status: "pending" }, { status: "revoked" }], "draft"]);
    }
  });

  it("holds no key to an answer that no longer fits (A-16)", async () => {
    // The address is removed just before the call asks for the send, so the request names none.
    for (const [again, phone] of [["pending", "+15555550144"], ["rejected", "+15555550145"]] as const) {
      const c = await open(), to = `back-${c.email}`, k = randomUUID();
      expect(await apErr(c.id, {}, k, afterFirstTenantTx(env, () => env.service((tx) => tx.query(
        "UPDATE crm_contacts SET normalized_email=NULL, e164_phone=$3 WHERE tenant_id=$1 AND id=$2", [env.a, c.contactId, phone])))))
        .toMatchObject({ details: { reason: "destination_changed", destination: null } });
      await setE(c.contactId, to);
      if (again === "rejected") { // The request for none is moved from the queue, and the new one is turned down there.
        await s().approveApproval(await pendId(c.id), {}, randomUUID()).catch(() => null);
        await s().rejectApproval(await pendId(c.id), {}, randomUUID());
      }
      expect(await apErr(c.id, {}, k)).toMatchObject({ details: { reason: "destination_changed", destination: null } });
      const now = await apErr(c.id, { destination: to }, k);
      expect(now).toMatchObject({ details: { reason: "destination_changed", destination: to, approvalId: await pendId(c.id) } });
      expect((await s().approveReply(c.id, { destination: to }, randomUUID())).result.status).toBe("approved");
    }
    // The reply was discarded, or sent with another key, after the answer was lost.
    for (const how of ["discarded", "approved", "sent"] as const) {
      const c = await open(), to = `gone-${c.email}`, k = randomUUID(), other = randomUUID();
      expect(await apErr(c.id, {}, k, afterFirstTenantTx(env, () => setE(c.contactId, to)))).toMatchObject({ details: { destination: to } });
      const send = () => s().approveReply(c.id, { destination: to }, other);
      const done = how === "discarded" ? await s().discardReply(c.id, {}, other) : await send();
      if (how === "sent") await worker().runOnce();
      expect((await reply(c.id)).status).toBe(how);
      for (const body of [{}, { destination: to }, { destination: c.email }]) {
        expect(await apErr(c.id, body, k), how).toMatchObject({ code: "Conflict", details: { reason: "not_draft", status: how } });
      }
      if (how !== "discarded") expect((await send()).actionId).toBe(done.actionId);
    }
  });
});
