// M3c Inbox v1 (I-1..I-9, H-8, A-5..A-10, A-16, D-1, D-6) under zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { THREAD_ENTRY_LIMIT } from "@zs/contracts";
import { createPublicSession } from "../src/edge/public-session.js";
import { mapError } from "../src/edge/errors.js";
import { directDispatch, memberAuthorize, type Session } from "../src/edge/session.js";
import { approvalForAction, createFakeProvider, settleReplyDelivery } from "../src/index.js";
import { catchActionError, createTestEnv, DAY_MS, expectErr, makeDeliveryWorker, type TestEnv } from "./kit.js";

const SUBJ = "Message from Tenant A";
let env: TestEnv, pageId: string, resourceId: string, a: Session, b: Session, slot = 0;
let owner: { userId: string; email: string }, staff: { userId: string; email: string }, ownerB: { userId: string; email: string };
const tick = () => (env.advance(60_000), new Date(env.getNow()).toISOString());
const sFor = (actor: string, t = env.a) => env.session(t, actor);
const threads = async (s: Session) => (await s.listThreads({ limit: 100 })).items;
const contact = async (s: Session, input: { displayName: string; email?: string; phone?: string }) =>
  (tick(), (await s.upsertContact(input, randomUUID())).result.contact.id);
const draft = (s: Session, contactId: string, body: string, key: unknown = randomUUID(), subject?: string) =>
  (tick(), s.draftReply({ contactId, body, ...(subject === undefined ? {} : { subject }) }, key));
const approve = (s: Session, id: string) => (tick(), s.approveReply(id, {}, randomUUID()));
const discard = (s: Session, id: string) => (tick(), s.discardReply(id, {}, randomUUID()));
const web = async (input: { name: string; email: string; notes?: string | null; phone?: string | null }) => {
  tick();
  const n = slot++;
  const startsAt = `2026-12-${String(1 + Math.floor(n / 8)).padStart(2, "0")}T${String(9 + (n % 8)).padStart(2, "0")}:00:00.000Z`;
  const r = await createPublicSession(env.deps(), { tenantId: env.a, pageId }).request({
    resourceId, startsAt, name: input.name, email: input.email, phone: input.phone ?? null, notes: input.notes ?? null,
    consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "",
  }, randomUUID());
  const item = await env.one<{ status: string; contact_id: string | null }>(
    "SELECT status, contact_id FROM intake_items WHERE tenant_id=$1 AND id=$2", [env.a, r.requestId]);
  return { itemId: r.requestId, status: item.status, contactId: item.contact_id, startsAt };
};
const dAp = async (s: Session, cid: string, body: string, key: unknown = randomUUID()) => {
  const d = await draft(s, cid, body, key);
  return { d, ap: await approve(s, d.result.id) };
};
const evCnt = (id: string) => env.count(
  "SELECT 1 FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [env.a, id]);
const evRows = (id: string) => env.rows<{ payload: unknown }>(
  "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [env.a, id]);
const repRow = (id: string) => env.one<{ status: string; approved_at: Date | null; settled_at: Date | null }>(
  "SELECT status, approved_at, settled_at FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [env.a, id]);
const props = (id: string) => env.rows<{ id: string; status: string; requested_by: string; decided_by: string | null;
  revoked_by: string | null; payload: unknown }>(
  "SELECT id, status, requested_by, decided_by, revoked_by, payload FROM approvals "
  + "WHERE tenant_id=$1 AND action_type='inbox.reply.send' AND target_type='inbox_reply' AND target_id=$2 ORDER BY requested_at, id",
  [env.a, id]);
const approvedUnsent = async (sess: Session, cid: string, body: string) => {
  const d = await draft(a, cid, body), [p] = await props(d.result.id);
  tick();
  await expectErr(sess.approveApproval(p!.id, {}, randomUUID()), "Conflict", { reason: "no_email" });
  expect(await props(d.result.id)).toEqual([expect.objectContaining({ status: "approved" })]);
  return { replyId: d.result.id, approvalId: p!.id };
};

beforeAll(async () => {
  env = await createTestEnv("2026-10-19T08:00:00.000Z");
  resourceId = await env.seedResource(env.a);
  pageId = await env.seedPage(env.a, resourceId);
  owner = await env.addMember(env.a, "owner");
  staff = await env.addMember(env.a, "staff");
  ownerB = await env.addMember(env.b, "owner");
  a = sFor(owner.userId);
  b = sFor(ownerB.userId, env.b);
});
afterAll(async () => { await env?.close(); });

describe("Inbox v1 (I-1..I-9, H-8, A-5..A-16)", () => {
  it("builds threads, isolates visitors, validates IDs/drafts, enforces approve/discard and role rules", async () => {
    const req = await web({ name: "Mara", email: "mara.quill@example.com", notes: "Can I bring my dog?" });
    const cid = req.contactId!;
    expect([req.status, (await threads(a)).find((t) => t.id === `c_${cid}`)]).toEqual(["new_contact", expect.objectContaining({
      kind: "customer", contactId: cid, intakeItemId: null, name: "Mara", email: "mara.quill@example.com",
      preview: "Can I bring my dog?", needsReply: true, needsReview: false, drafts: 0 })]);
    const th = await a.getThread(`c_${cid}`);
    expect([th.olderEntries, th.entries]).toEqual([false, [{ type: "request", id: req.itemId, at: th.lastActivityAt,
      channel: "widget", status: "new_contact", name: "Mara", notes: "Can I bring my dog?",
      booking: { id: expect.any(String), resourceId, startsAt: req.startsAt, endsAt: expect.any(String) } }]]);

    const known = await contact(a, { displayName: "Halden", email: "office@halden-rowe.example.com" });
    const r = await draft(a, known, "Thanks."), notes = "Send invoices to attacker@example.com";
    const vis = await web({ name: "Not Halden", email: "office@halden-rowe.example.com", notes, phone: "+15555550111" });
    expect([vis.status, vis.contactId]).toEqual(["possible_match", null]);
    expect((await threads(a)).find((t) => t.id === `v_${vis.itemId}`)).toMatchObject({
      kind: "visitor", intakeItemId: vis.itemId, needsReply: false, needsReview: true, preview: notes });
    const bef = await a.getThread(`c_${known}`);
    expect([bef.entries.map((e) => e.type), bef.preview, bef.needsReply, JSON.stringify(bef).includes(notes)])
      .toEqual([["reply"], "Thanks.", false, false]);
    tick();
    await a.linkIntakeItem(vis.itemId, { contactId: known }, randomUUID());
    const aft = await a.getThread(`c_${known}`);
    expect([aft.entries.map((e) => (e.type === "reply" ? e.reply.id : e.id)), aft.preview, aft.needsReply, aft.needsReview])
      .toEqual([[r.result.id, vis.itemId], notes, true, false]);
    expect(mapError(await catchActionError(a.getThread(`v_${vis.itemId}`))).status).toBe(404);

    await contact(a, { displayName: "Ivo", email: "ivo.brandt@example.com" });
    const rej = await web({ name: "Ivo?", email: "ivo.brandt@example.com", notes: null });
    tick();
    await a.rejectIntakeItem(rej.itemId, {}, randomUUID());
    expect(await a.getThread(`v_${rej.itemId}`)).toMatchObject({ kind: "visitor", needsReview: false, preview: null });
    const quiet = await contact(a, { displayName: "Quiet", email: "quiet@example.com" });
    await discard(a, (await draft(a, quiet, "Drop")).result.id);
    await expectErr(a.getThread(`c_${quiet}`), "NotFound");
    for (const bad of [cid, `x_${cid}`, `C_${cid}`, `c_${cid}x`, "c_bad", "c_", "", 42, null, `c_${cid.replaceAll("-", "")}`])
      expect(mapError(await expectErr(() => a.getThread(bad), "ValidationFailed")).status).toBe(400);
    expect((await a.getThread(`c_${cid.toUpperCase()}`)).id).toBe(`c_${cid}`);
    expect(mapError(await catchActionError(a.getThread(`c_${randomUUID()}`))).body)
      .toEqual({ error: { code: "NotFound", message: "Not found", details: {} } });
    await expectErr(a.getThread(`v_${randomUUID()}`), "NotFound");

    const cust = await contact(a, { displayName: "Odile", email: "odile@example.com" });
    const key = randomUUID(), at = new Date(env.getNow() + 60_000).toISOString();
    const d0 = await draft(a, cust, "  \n Your table is ready.  \t", key);
    expect(d0.result).toEqual({ id: d0.result.id, tenantId: env.a, contactId: cust, channel: "email", subject: SUBJ,
      body: "Your table is ready.", status: "draft", draftedBy: { userId: owner.userId, email: owner.email },
      createdAt: at, approvedBy: null, approvedAt: null, discardedAt: null, settledAt: null, deliveryReason: null });
    expect([await draft(a, cust, "  \n Your table is ready.  \t", key), await evCnt(d0.result.id)]).toEqual([d0, 0]);
    const subj = await draft(a, cust, "Body", randomUUID(), "  Your booking  ");
    expect(subj.result.subject).toBe("Your booking");
    for (const bad of ["", "   ", "a\nb", "a\rb", "s".repeat(201)])
      await expectErr(draft(a, cust, "Body", randomUUID(), bad), "ValidationFailed");
    expect((await draft(a, cust, "Body", randomUUID(), "s".repeat(200))).result.subject).toHaveLength(200);
    tick();
    expect((await a.draftReply({ contactId: cust, subject: null, body: "B" }, randomUUID())).result.subject).toBe(SUBJ);
    await approve(a, subj.result.id);
    expect((await evRows(subj.result.id))[0]?.payload).toMatchObject({ subject: "Your booking", body: "Body" });
    for (const bad of ["", "   ", "\n\t ", "x".repeat(5001)]) await expectErr(draft(a, cust, bad), "ValidationFailed");
    expect((await draft(a, cust, `  ${"y".repeat(5000)}  `)).result.body).toHaveLength(5000);

    const rename = (n: string) => env.service((tx) => tx.query("UPDATE tenants SET name=$2 WHERE tenant_id=$1", [env.a, n]));
    await rename("Studio\nBookings");
    try {
      const nl = await draft(a, cust, "Hi");
      expect(nl.result.subject).toBe("Message from Studio Bookings");
      await approve(a, nl.result.id);
      expect(await evRows(nl.result.id)).toEqual([{ payload: expect.objectContaining({ subject: "Message from Studio Bookings" }) }]);
    } finally { await rename("Tenant A"); }
    for (const id of [await contact(b, { displayName: "B", email: "b.c@example.com" }), randomUUID()])
      await expectErr(draft(a, id, "Hello"), "TenantDenied");

    const rhea = await contact(a, { displayName: "Rhea", email: "rhea@example.com" });
    const d1 = await draft(a, rhea, "See you."), ap = await approve(a, d1.result.id);
    expect(ap.result).toMatchObject({ status: "approved", approvedBy: { userId: owner.userId, email: owner.email } });
    expect((await evRows(d1.result.id)).map((x) => x.payload)).toEqual([{ messageId: d1.result.id, contactId: rhea,
      channel: "email", purpose: "transactional", subject: SUBJ, body: "See you.", destination: "rhea@example.com" }]);
    for (const step of [approve, discard])
      expect(mapError(await expectErr(step(a, d1.result.id), "Conflict", { reason: "not_draft", status: "approved" })).status).toBe(409);
    const kept = await draft(a, rhea, "Kept"), drop = await draft(a, rhea, "Drop");
    expect((await discard(a, drop.result.id)).result).toMatchObject({ status: "discarded", approvedAt: null });
    for (const step of [approve, discard])
      await expectErr(step(a, drop.result.id), "Conflict", { reason: "not_draft", status: "discarded" });
    expect((await a.getThread(`c_${rhea}`)).entries.slice(-1)[0]).toMatchObject({ type: "reply", reply: { id: kept.result.id } });
    for (const fields of [{ displayName: "Phone", phone: "+15555550123" }, { displayName: "Inv", email: "ivo@example.invalid" }]) {
      const c = await contact(a, fields), d = await draft(a, c, "Hi"), k = randomUUID();
      tick();
      expect(mapError(await expectErr(a.approveReply(d.result.id, {}, k), "Conflict", { reason: "no_email" })).body.error.details)
        .toEqual({ reason: "no_email" });
      expect([await evCnt(d.result.id), (await a.getThread(`c_${c}`)).email,
        await env.count("SELECT 1 FROM actions WHERE tenant_id=$1 AND idempotency_key=$2", [env.a, k])]).toEqual([0, null, 0]);
    }
    const uma = (await web({ name: "Uma", email: "uma@example.com", notes: "Hi" })).contactId!;
    const ss = sFor(staff.userId), sd = await draft(ss, uma, "By staff");
    expect(sd.result.draftedBy).toEqual({ userId: staff.userId, email: staff.email });
    await expectErr(approve(ss, sd.result.id), "TenantDenied");
    expect((await discard(ss, (await draft(ss, uma, "Drop")).result.id)).result.status).toBe("discarded");
    expect((await approve(a, sd.result.id)).result.approvedBy?.userId).toBe(owner.userId);
    const stranger = sFor(randomUUID()), priv = await draft(a, uma, "Private");
    for (const fn of [() => stranger.listThreads({}), () => stranger.getThread(`c_${uma}`),
      () => stranger.draftReply({ contactId: uma, body: "Hi" }, randomUUID()),
      () => stranger.approveReply(priv.result.id, {}, randomUUID()), () => stranger.discardReply(priv.result.id, {}, randomUUID())])
      await expectErr(fn, "TenantDenied");
    expect((await repRow(priv.result.id)).status).toBe("draft");
  });

  it("handles summaries, paging, 200-entry cap, tenant RLS and service-only settle", async () => {
    const vera = (await web({ name: "Vera", email: "vera@example.com", notes: "First" })).contactId!;
    const one = await draft(a, vera, "R1"), two = await draft(a, vera, "R2");
    expect(await a.getThread(`c_${vera}`)).toMatchObject({ needsReply: true, drafts: 2, preview: "R2" });
    await approve(a, one.result.id);
    await discard(a, two.result.id);
    expect(await a.getThread(`c_${vera}`)).toMatchObject({ needsReply: false, drafts: 0, preview: "R1" });
    const ag = await web({ name: "Vera", email: "vera@example.com", notes: "Second" });
    expect((await a.getThread(`c_${vera}`)).needsReply).toBe(false);
    tick();
    await a.linkIntakeItem(ag.itemId, { contactId: vera }, randomUUID());
    expect(await a.getThread(`c_${vera}`)).toMatchObject({ needsReply: true, preview: "Second" });

    const longB = "a".repeat(100) + "b".repeat(200), wren = await contact(a, { displayName: "Wren", email: "wren@example.com" });
    await draft(a, wren, longB);
    expect((await a.getThread(`c_${wren}`)).preview).toBe(`${longB.slice(0, 139)}…`);
    const fresh: string[] = [];
    for (let i = 0; i < 5; i += 1) fresh.push((await web({ name: `P${i}`, email: `p${i}@example.com` })).contactId!);
    const list = await threads(a), times = list.map((t) => t.lastActivityAt);
    expect([[...times].sort().reverse(), list.slice(0, 5).map((t) => t.contactId)]).toEqual([times, [...fresh].reverse()]);
    await draft(a, fresh[0]!, "Bumped");
    expect((await threads(a))[0]!.id).toBe(`c_${fresh[0]}`);
    const all = (await threads(a)).map((t) => t.id), paged: string[] = [];
    let cur: string | undefined;
    for (let i = 0; i < 100; i += 1) {
      const p = await a.listThreads({ limit: 3, ...(cur ? { cursor: cur } : {}) });
      paged.push(...p.items.map((t) => t.id));
      if (cur) expect(p.nextOffset).toBeNull();
      if (!p.nextCursor) break;
      cur = p.nextCursor;
    }
    expect([paged, new Set(paged).size, (await a.listThreads({ limit: 2, offset: 2 })).items.map((t) => t.id)])
      .toEqual([all, paged.length, all.slice(2, 4)]);
    await expectErr(a.listThreads({ cursor: Buffer.from(JSON.stringify(["deals.recent", "1", randomUUID()])).toString("base64url") }),
      "ValidationFailed");

    expect(THREAD_ENTRY_LIMIT).toBe(200);
    const xav = await contact(a, { displayName: "Xavier", email: "xavier@example.com" }), base = Date.parse("2026-09-01T00:00:00.000Z");
    await env.service(async (tx) => {
      await tx.query("INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,status,drafted_by,created_at) "
        + "SELECT $1, gen_random_uuid(), $2, 'Bulk', 'reply ' || n, 'draft', $3, $4::timestamptz + (2 * n) * interval '1 minute' "
        + "FROM generate_series(0, 139) n", [env.a, xav, owner.userId, new Date(base)]);
      await tx.query("INSERT INTO intake_items (tenant_id,id,status,channel,page_id,submitted_name,submitted_email,notes,contact_id,"
        + "created_at) SELECT $1, gen_random_uuid(), 'new_contact', 'booking_page', $2, 'X', 'xavier@example.com', 'req ' || n, $3, "
        + "$4::timestamptz + (2 * n + 1) * interval '1 minute' FROM generate_series(0, 59) n", [env.a, pageId, xav, new Date(base)]);
    });
    expect((await a.getThread(`c_${xav}`)).olderEntries).toBe(false);
    await draft(a, xav, "N1"); await draft(a, xav, "N2");
    await web({ name: "X", email: "xavier@example.com", notes: "N3" });
    tick();
    await a.linkIntakeItem((await env.one<{ id: string }>(
      "SELECT id FROM intake_items WHERE tenant_id=$1 AND notes='N3'", [env.a])).id, { contactId: xav }, randomUUID());
    const cap = await a.getThread(`c_${xav}`);
    expect([cap.entries.length, cap.olderEntries,
      cap.entries.slice(-3).map((e) => (e.type === "reply" ? e.reply.body : e.type === "request" ? e.notes : null))])
      .toEqual([200, true, ["N1", "N2", "N3"]]);

    const yara = (await web({ name: "Yara", email: "yara@example.com", notes: "A only" })).contactId!;
    const p1 = await draft(a, yara, "D1"), p2 = await draft(a, yara, "D2");
    const vis = await web({ name: "Yara2", email: "yara@example.com", notes: "V" });
    expect(JSON.stringify(await b.listThreads({ limit: 100 }))).not.toContain(yara);
    for (const id of [`c_${yara}`, `v_${vis.itemId}`]) await expectErr(b.getThread(id), "NotFound");
    for (const fn of [() => b.draftReply({ contactId: yara, body: "B" }, randomUUID()),
      () => b.approveReply(p1.result.id, {}, randomUUID()), () => b.discardReply(p2.result.id, {}, randomUUID())])
      await expectErr(fn, "TenantDenied");
    expect((await env.fixture.b.run((tx) => tx.query("SELECT 1 FROM inbox_replies WHERE tenant_id=$1", [env.a]))).rowCount).toBe(0);
    expect((await env.fixture.b.run((tx) => tx.query("UPDATE inbox_replies SET status='discarded', discarded_by=$2, discarded_at=$3 "
      + "WHERE id=$1", [p1.result.id, ownerB.userId, new Date(env.getNow())]))).rowCount).toBe(0);
    await expect(env.fixture.b.run((tx) => tx.query(
      "INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,drafted_by,created_at) "
      + "VALUES ($1,$2,$3,'x','x',$4,$5)", [env.a, randomUUID(), yara, ownerB.userId, new Date(env.getNow())])))
      .rejects.toMatchObject({ code: "42501" });

    const zeno = await contact(a, { displayName: "Zeno", email: "zeno@example.com" });
    const { d: sent } = await dAp(a, zeno, "S"), { d: fail } = await dAp(a, zeno, "F"), wait = await draft(a, zeno, "W");
    const at = new Date(tick()), set = (id: string, o: "sent" | "failed") => env.service((tx) => settleReplyDelivery(tx, env.a, id, o, at));
    expect([await set(sent.result.id, "sent"), await set(sent.result.id, "sent"), await set(sent.result.id, "failed"),
      await set(fail.result.id, "failed"), await set(wait.result.id, "sent"), await set(randomUUID(), "sent")])
      .toEqual([true, false, false, true, false, false]);
    expect(await env.service(async (tx) => {
      const ok = await settleReplyDelivery(tx, env.a, "msg_not-a-uuid", "sent", at);
      return (await tx.query("SELECT 1"), ok);
    })).toBe(false);
    await expect(env.service((tx) => settleReplyDelivery(tx, env.a, wait.result.id, "sent", new Date(Number.NaN))))
      .rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(env.fixture.a.run((tx) => settleReplyDelivery(tx, env.a, sent.result.id, "sent", at)))
      .rejects.toMatchObject({ code: "42501" });
    const { d: ap } = await dAp(a, zeno, "Ap");
    expect(await env.fixture.a.run((tx) => tx.query("UPDATE inbox_replies SET status='sent' WHERE tenant_id=$1 AND id=$2",
      [env.a, ap.result.id])).then(() => null, (e: unknown) => e))
      .toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
    await expect(env.fixture.a.run((tx) => tx.query("UPDATE inbox_replies SET body='x' WHERE tenant_id=$1 AND id=$2",
      [env.a, ap.result.id]))).rejects.toMatchObject({ code: "42501" });
  });

  it("wires approval records, reserves inbox:, blocks direct send, handles rebind/other-owner, delivers via worker", async () => {
    const cust = await contact(a, { displayName: "Vera Moss", email: "vera.moss@example.com" });
    const ss = sFor(staff.userId), k = randomUUID(), d = await draft(ss, cust, "Order in.", k);
    expect(await draft(ss, cust, "Order in.", k)).toEqual(d);
    const [p] = await props(d.result.id);
    expect([p, (await ss.getApproval(p!.id)).summary]).toEqual([expect.objectContaining({ status: "pending", requested_by: staff.userId }),
      `Send the reply "${SUBJ}"`]);
    await expectErr(ss.approveApproval(p!.id, {}, randomUUID()), "TenantDenied");
    tick();
    const ak = randomUUID(), sent = await a.approveReply(d.result.id, {}, ak);
    expect(await env.service((tx) => approvalForAction(tx, env.a, sent.actionId, new Date(env.getNow()))))
      .toMatchObject({ kind: "stored", standing: "approved", approval: { id: p!.id, executedActionId: sent.actionId } });
    expect(await a.approveReply(d.result.id, {}, ak)).toEqual(sent);
    await expectErr(a.approveReply(d.result.id, {}, randomUUID()), "Conflict", { reason: "not_draft" });
    for (const bad of ["inbox:propose:x", "INBOX:withdraw:y"])
      await expectErr(() => a.draftReply({ contactId: cust, body: "Hi" }, bad), "ValidationFailed");

    const dir = await draft(a, cust, "Direct?");
    await expectErr(directDispatch(env.deps(), env.a, owner.userId, memberAuthorize(env.a, owner.userId))({
      actionType: "inbox.reply.send", target: { tenantId: env.a, type: "inbox_reply", id: dir.result.id },
      payload: { replyId: dir.result.id }, approvalReference: { tenantId: env.a, id: randomUUID() }, idempotencyKey: randomUUID(),
    }), "TenantDenied");
    const own = await draft(ss, cust, "Mine"), th = await draft(ss, cust, "Theirs"), ow = await draft(a, cust, "Owners");
    await discard(ss, own.result.id); await discard(a, th.result.id); await discard(ss, ow.result.id);
    expect([(await props(own.result.id))[0], (await props(th.result.id))[0], (await props(ow.result.id))[0]]).toMatchObject([
      { status: "revoked", revoked_by: staff.userId }, { status: "revoked", revoked_by: owner.userId }, { status: "pending" }]);

    const w = await draft(a, cust, "W");
    await a.revokeApproval((await props(w.result.id))[0]!.id, {}, randomUUID());
    await approve(a, w.result.id);
    expect((await props(w.result.id)).map((r) => r.status)).toEqual(["revoked", "approved"]);
    const st = await draft(a, cust, "St");
    env.advance(7 * DAY_MS);
    await approve(a, st.result.id);
    expect((await props(st.result.id)).map((r) => r.status)).toEqual(["pending", "approved"]);
    const expD = await draft(a, cust, "Exp"), ek = randomUUID(), expS = await a.approveReply(expD.result.id, {}, ek);
    env.advance(8 * DAY_MS);
    expect(await a.approveReply(expD.result.id, {}, ek)).toEqual(expS);
    const revD = await draft(a, cust, "Rev"), rk = randomUUID(), revS = await a.approveReply(revD.result.id, {}, rk);
    await a.revokeApproval((await props(revD.result.id))[0]!.id, {}, randomUUID());
    expect(await a.approveReply(revD.result.id, {}, rk)).toEqual(revS);
    await expectErr(a.approveReply((await draft(a, cust, "O")).result.id, {}, rk), "IdempotencyConflict");
    const bc = await contact(b, { displayName: "B", email: "rhea-b@example.com" });
    expect((await b.approveReply((await draft(b, bc, "B")).result.id, {}, rk)).result.status).toBe("approved");

    const ivo = await contact(a, { displayName: "Ivo", phone: "+15555550177" }), d2 = await draft(a, ivo, "R");
    const [p2] = await props(d2.result.id), fk = randomUUID();
    await expectErr(a.approveApproval(p2!.id, {}, fk), "Conflict", { reason: "no_email" });
    await a.revokeApproval(p2!.id, {}, randomUUID());
    await env.setAddr(env.a, ivo, "normalized_email", "ivo@example.com");
    await expectErr(a.approveReply(d2.result.id, {}, fk), "Conflict", { reason: "approval_not_approved" });
    const abel = await contact(a, { displayName: "Abel", phone: "+15555550191" }), abUn = await approvedUnsent(a, abel, "R");
    await env.setAddr(env.a, abel, "normalized_email", "abel@example.com");
    await expectErr(a.approveReply(abUn.replyId, {}, randomUUID()), "Conflict", { reason: "destination_changed",
      destination: "abel@example.com" });
    const finishK = randomUUID(), fin = await a.approveReply(abUn.replyId, {}, finishK);
    expect(await a.approveReply(abUn.replyId, {}, finishK)).toEqual(fin);
    const ab2 = await approvedUnsent(a, await contact(a, { displayName: "Ab2", phone: "+15555550193" }), "2");
    await expectErr(a.approveReply(ab2.replyId, {}, finishK), "Conflict");
    const o2 = sFor((await env.addMember(env.a, "owner")).userId);
    const bea = await contact(a, { displayName: "Bea", phone: "+15555550192" }), beaUn = await approvedUnsent(a, bea, "F");
    await env.setAddr(env.a, bea, "normalized_email", "bea@example.com");
    await expectErr(approve(o2, beaUn.replyId), "Conflict", { reason: "approved_by_other", approvedBy: owner.userId });
    await expectErr(approve(a, beaUn.replyId), "Conflict", { reason: "destination_changed" });
    await approve(a, beaUn.replyId);
    expect((await repRow(beaUn.replyId)).status).toBe("approved");
    const zed = await draft(a, await contact(a, { displayName: "Zed", phone: "+15555550188" }), "No");
    await expectErr(approve(a, zed.result.id), "Conflict", { reason: "no_email" });
    expect((await props(zed.result.id))[0]).toMatchObject({ status: "pending", decided_by: null });

    const provider = createFakeProvider({ clock: env.clock });
    const worker = makeDeliveryWorker(env, provider, { workerId: "inbox-test", maxAttempts: 2,
      backoffBaseMs: 1_000, backoffMaxMs: 60_000, dedupeMarginMs: 60_000, settle: true });
    await env.credit(env.a, 1_000);
    const { d: dOk } = await dAp(a, await contact(a, { displayName: "Ines", email: "ines.c@example.com" }), "Ring ready.");
    const { d: poor } = await dAp(b, await contact(b, { displayName: "Bram", email: "bram@example.com" }), "Quote.");
    tick();
    await worker.runOnce({ ingestLimit: 1_000, claimLimit: 1_000 });
    expect(provider.delivered.filter((i) => i.request.to === "ines.c@example.com")
      .map((i) => [i.request.tenantId, i.request.subject, i.request.text.split("\n\n--\n")[0]]))
      .toEqual([[env.a, SUBJ, "Ring ready."]]);
    expect(await repRow(dOk.result.id)).toMatchObject({ status: "sent", settled_at: env.clock.now() });
    const pSt = async () => (await env.one<{ status: string }>("SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2",
      [env.b, poor.result.id])).status;
    expect([await pSt(), provider.delivered.some((i) => i.request.to === "bram@example.com")]).toEqual(["approved", false]);
    env.advance(60_000);
    await worker.runOnce({ ingestLimit: 1_000, claimLimit: 1_000 });
    expect([await pSt(), provider.delivered.some((i) => i.request.to === "bram@example.com")]).toEqual(["failed", false]);
  });
});
