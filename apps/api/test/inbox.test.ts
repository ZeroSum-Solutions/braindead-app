// inbox-home.md I-1..I-8, IE-24, A-16, H-6 over HTTP as zs_runtime on Postgres.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { MESSAGE_SEND_REQUESTED, replyOutputSchema, threadDetailSchema, threadPageSchema } from "@zs/contracts";
import { inboundSenderKey } from "@zs/core";
import { call, KEY_SECRET, NOW, provisionPage, signedInMember, type MemberSetup, type PageSetup, type TenantSetup } from "./helpers.js";
import { addAllWeekResource, errOf, expectErr, expectReplay, useApi } from "./helpers-t09.js";

const lim = { limit: 1000, windowMs: 600_000 };
let [now, slot, addr, calId] = [Date.parse(NOW), 0, 0, ""];
const api = useApi({ clock: { now: () => new Date(now) }, publicIntake: { keySecrets: { current: KEY_SECRET },
  clientIp: { header: "x-real-ip" }, limits: { addressWrites: lim, addressReads: lim,
    tenantWrites: { limit: 1000, windowMs: 3_600_000 } } } });
let [page, staff]: [PageSetup, MemberSetup] = [] as never;
const tick = (sec = 10) => { now += sec * 1000; return new Date(now).toISOString(); };
beforeAll(async () => {
  calId = await addAllWeekResource(api.h.fixture, api.h.a.tenantId, "Fitting room", 0, 1440);
  page = await provisionPage(api.h, api.h.a, { resourceIds: [calId] });
  staff = await signedInMember(api.h.database, api.h.fixture, api.h.a.tenantId, "staff");
});
const req = async (over: Record<string, unknown> = {}) => {
  const { app, a, fixture } = api.h;
  const body = { resourceId: calId, startsAt: new Date(Date.parse(NOW) + (++slot) * 3_600_000).toISOString(), name: "Mira Rowe",
    email: `mira.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null, notes: null, consent: { email: false, sms: false },
    disclosureVersion: "v1", channel: "widget", website: "", ...over };
  const res = await call(app, "POST", `/public/v1/pages/${page.key}/requests`,
    { body, key: randomUUID(), headers: { "X-Real-IP": `203.0.113.${(++addr % 250) + 1}` } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const item = (await fixture.service((tx) => tx.query<{ contact_id: string | null; status: string }>(
    "SELECT contact_id,status FROM intake_items WHERE tenant_id=$1 AND id=$2", [a.tenantId, res.body.requestId]))).rows[0]!;
  return { requestId: res.body.requestId as string, contactId: item.contact_id, status: item.status, body, reply: res.body };
};
const get = (p: string, t = api.h.a.token) => call(api.h.app, "GET", p, { token: t });
const draft = (b: unknown, t = api.h.a.token, k: string = randomUUID()) =>
  call(api.h.app, "POST", "/v1/inbox/replies", { token: t, key: k, body: b });
const draftOk = async (b: unknown, t = api.h.a.token) => replyOutputSchema.parse((await draft(b, t)).body).result;
const step = (id: string, a: "approve" | "discard", t = api.h.a.token, body: unknown = {}, k: string = randomUUID()) =>
  call(api.h.app, "POST", `/v1/inbox/replies/${id}/${a}`, { token: t, key: k, body });
const allT = async (t = api.h.a.token) => threadPageSchema.parse((await get("/v1/inbox/threads?limit=100", t)).body).items;
const detailT = async (id: string, t = api.h.a.token) => threadDetailSchema.parse((await get(`/v1/inbox/threads/${id}`, t)).body);
const outbox = (t: TenantSetup) => api.h.fixture.service(async (tx) => (await tx.query<{ event_type: string; payload: unknown }>(
  "SELECT event_type,payload FROM outbox WHERE tenant_id=$1 AND event_type=$2 ORDER BY created_at,id",
  [t.tenantId, MESSAGE_SEND_REQUESTED])).rows);
const mkContact = async (b: Record<string, unknown>) => {
  const r = await call(api.h.app, "POST", "/v1/crm/contacts", { token: api.h.a.token, key: randomUUID(), body: b });
  expect(r.status).toBeLessThan(300); return r.body.result.contact.id as string;
};
describe("inbox threads, replies and tenant isolation", () => {
  it("handles customer/visitor/sender threads, linking, cursor paging, ID checks (I-1..I-3, I-8, IE-24)", async () => {
    const { h } = api;
    const [at, r1] = [tick(), await req({ name: "Ines Marchetti", notes: "Resizing my grandmother's ring, size 6 to 7?" })];
    const [tid, sum] = [`c_${r1.contactId!}`, (await allT()).find((t) => t.id === `c_${r1.contactId!}`)];
    expect([r1.status, sum]).toEqual(["new_contact", { id: tid, kind: "customer", contactId: r1.contactId, intakeItemId: null,
      name: "Ines Marchetti", email: r1.body.email, preview: "Resizing my grandmother's ring, size 6 to 7?", lastActivityAt: at,
      needsReply: true, needsReview: false, drafts: 0 }]);
    const d1 = await get(`/v1/inbox/threads/${tid}`);
    expect([d1.status, threadDetailSchema.parse(d1.body), (await get(`/v1/inbox/threads/${tid.toUpperCase().replace("C_", "c_")}`)).body])
      .toEqual([200, { ...sum, phone: null, olderEntries: false, entries: [{ type: "request", id: r1.requestId, at, channel: "widget",
        status: "new_contact", name: "Ines Marchetti", notes: "Resizing my grandmother's ring, size 6 to 7?",
        booking: { id: expect.any(String), resourceId: calId, startsAt: r1.reply.startsAt, endsAt: r1.reply.endsAt } }] }, d1.body]);
    const email = `noor.${randomUUID().slice(0, 8)}@example.com`;
    const ex = await mkContact({ displayName: "Noor Halvorsen", email });
    const match = await req({ name: "Noor H", email, notes: "Is the pearl strand ready?" });
    const vid = `v_${match.requestId}`;
    expect([match.status, match.contactId, (await allT()).find((t) => t.id === vid), (await get(`/v1/inbox/threads/c_${ex}`)).status])
      .toMatchObject(["possible_match", null, { kind: "visitor", contactId: null, intakeItemId: match.requestId, name: "Noor H",
        needsReview: true, needsReply: false }, 404]);
    expect([(await call(h.app, "POST", `/v1/intake/items/${match.requestId}/link`, { token: h.a.token, key: randomUUID(),
      body: { contactId: ex } })).status, (await get(`/v1/inbox/threads/${vid}`)).status]).toEqual([200, 404]);
    const linked = await detailT(`c_${ex}`);
    expect([linked, linked.entries.map((e) => e.type === "request" && e.status)])
      .toMatchObject([{ kind: "customer", name: "Noor Halvorsen", preview: "Is the pearl strand ready?", needsReply: true }, ["linked"]]);
    await req(); await req();
    const all = (await allT()).map((t) => t.id);
    const p1 = threadPageSchema.parse((await get("/v1/inbox/threads?limit=2")).body);
    const p2 = threadPageSchema.parse((await get(`/v1/inbox/threads?limit=2&cursor=${p1.nextCursor}`)).body);
    expect([p1.items.map((t) => t.id), p2.items.map((t) => t.id), (await get("/v1/inbox/threads?limit=0")).status])
      .toEqual([all.slice(0, 2), all.slice(2, 4), 400]);
    for (const bad of ["nope", `x_${randomUUID()}`, `c_${randomUUID()}x`, randomUUID(), "c_"])
      expectErr(await get(`/v1/inbox/threads/${bad}`), 400, "ValidationFailed");
    for (const u of [`c_${randomUUID()}`, `v_${randomUUID()}`])
      expect(expectErr(await get(`/v1/inbox/threads/${u}`), 404, "NotFound"))
        .toEqual({ code: "NotFound", message: "Not found", details: {} });
    const [from, eid, eat] = [`sam.${randomUUID().slice(0, 8)}@example.org`, randomUUID(), tick()];
    const addrId = await h.fixture.service(async (tx) => (await tx.query<{ id: string }>(
      "SELECT id FROM inbound_email_addresses WHERE tenant_id=$1 AND status='active'", [h.a.tenantId])).rows[0]!.id);
    await h.database.db.tenant(h.a.tenantId, (tx) => tx.query(
      "INSERT INTO inbound_emails (tenant_id,id,address_id,provider,provider_email_id,from_address,subject,"
      + "received_at,sender_key,created_at) VALUES ($1,$2,$3,'resend',$4,$5,'Ring sizing',$6,$7,$6)",
      [h.a.tenantId, eid, addrId, `em_${eid}`, from, eat, inboundSenderKey(h.a.tenantId, from)]));
    const sid = `e_${inboundSenderKey(h.a.tenantId, from)}`;
    expect((await allT()).find((t) => t.id === sid)).toMatchObject({ kind: "sender", contactId: null, name: from, email: from,
      preview: "Ring sizing", needsReview: true, lastActivityAt: eat });
    const st = await get(`/v1/inbox/threads/${sid}`);
    expect([st.status, threadDetailSchema.parse(st.body).entries, (await get(`/v1/inbox/threads/${sid}`, h.b.token)).status,
      (await allT(h.b.token)).some((t) => t.id === sid), (await get(`/v1/inbox/threads/e_${randomUUID()}`)).status,
      (await get(`/v1/inbox/threads/e_${randomUUID()}x`)).status]).toEqual([
      200, [{ type: "email", id: eid, at: eat, fromAddress: from, fromName: null, subject: "Ring sizing", contentPending: true }],
      404, false, 404, 400]);
  });
  it("manages replies, conflicts (A-16), staff roles (H-6), validation, and tenant isolation (I-4..I-7)", async () => {
    const { h } = api; const { contactId } = await req({ name: "Lucia Fenwick", notes: "Do you restring pearls?" });
    const [before, draftedAt, dk] = [await outbox(h.a), tick(), randomUUID()];
    const db = { contactId: contactId!, subject: "  Your pearl strand  ",
      body: "  Yes, we restring pearls on site. Bring it in any weekday.  " };
    const reply = replyOutputSchema.parse((await expectReplay(() => draft(db, h.a.token, dk), 201)).body).result;
    expect(reply).toEqual({ id: reply.id, tenantId: h.a.tenantId, contactId, channel: "email", subject: "Your pearl strand",
      body: "Yes, we restring pearls on site. Bring it in any weekday.", status: "draft",
      draftedBy: { userId: h.a.actorId, email: h.a.email }, createdAt: draftedAt,
      approvedBy: null, approvedAt: null, discardedAt: null, settledAt: null, deliveryReason: null });
    expect([await outbox(h.a), await detailT(`c_${contactId}`)])
      .toMatchObject([before, { drafts: 1, needsReply: true, preview: reply.body }]);
    const [approvedAt, ak] = [tick(), randomUUID()];
    const approved = await expectReplay(() => step(reply.id, "approve", h.a.token, {}, ak), 200);
    expect([replyOutputSchema.parse(approved.body).result, await outbox(h.a), await detailT(`c_${contactId}`)]).toMatchObject([
      { ...reply, status: "approved", approvedBy: { userId: h.a.actorId, email: h.a.email }, approvedAt },
      [...before, { event_type: MESSAGE_SEND_REQUESTED, payload: { messageId: reply.id, contactId, channel: "email",
        purpose: "transactional", subject: "Your pearl strand", body: reply.body,
        destination: expect.stringMatching(/^mira\.[0-9a-f]{8}@haldenrowe\.example$/) } }],
      { drafts: 0, needsReply: false }]);
    for (const a of ["approve", "discard"] as const)
      expectErr(await step(reply.id, a), 409, "Conflict", { reason: "not_draft", status: "approved" });
    expect((await draftOk({ contactId: (await req()).contactId, body: "Thanks." })).subject).toBe("Message from Tenant A");
    const [d, b0] = [await req({ notes: "Can I change my time?" }), await outbox(h.a)]; tick();
    const dr = await draftOk({ contactId: d.contactId, body: "Which day?" }); const discAt = tick();
    expect([replyOutputSchema.parse((await step(dr.id, "discard")).body).result, await detailT(`c_${d.contactId}`), await outbox(h.a)])
      .toMatchObject([{ status: "discarded", discardedAt: discAt, approvedAt: null }, { drafts: 0, preview: "Can I change my time?" }, b0]);
    expectErr(await step(dr.id, "approve"), 409, "Conflict", { reason: "not_draft", status: "discarded" });
    const dcr = await draftOk({ contactId: (await req({ notes: "Is my ring ready?" })).contactId, body: "Ready." });
    expectErr(await step(dcr.id, "approve", h.a.token, { destination: "someone-else@haldenrowe.example" }), 409, "Conflict",
      { reason: "destination_changed", destination: expect.stringMatching(/@haldenrowe\.example$/) });
    const moved = `moved-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    await h.fixture.service((tx) => tx.query("UPDATE crm_contacts SET normalized_email=$3 WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, dcr.contactId, moved]));
    const reb = await step(dcr.id, "approve");
    expect([reb.status, errOf(reb).details, (await step(dcr.id, "approve", h.a.token, { destination: moved })).status])
      .toEqual([409, { reason: "destination_changed", destination: moved, approvalId: expect.stringMatching(/^[0-9a-f-]{36}$/) }, 200]);
    const noEmail = await mkContact({ displayName: "Desmond Lyle", phone: "+12025550104" });
    const nr = await draftOk({ contactId: noEmail, body: "Ready." });
    expect([expectErr(await step(nr.id, "approve"), 409, "Conflict"), await detailT(`c_${noEmail}`)])
      .toMatchObject([{ code: "Conflict", message: "Request conflicts with the current state", details: { reason: "no_email" } },
        { drafts: 1, email: null }]);
    const st = await req({ notes: "Staff can see this" });
    const sr = await draftOk({ contactId: st.contactId, body: "In touch." }, staff.token); const b1 = await outbox(h.a);
    expect([(await allT(staff.token)).some((t) => t.id === `c_${st.contactId}`), (await get(`/v1/inbox/threads/c_${st.contactId}`,
      staff.token)).status, sr.draftedBy]).toEqual([true, 200, { userId: staff.actorId, email: staff.email }]);
    expectErr(await step(sr.id, "approve", staff.token), 403, "Forbidden");
    expect([await outbox(h.a), (await detailT(`c_${st.contactId}`)).drafts]).toEqual([b1, 1]);
    const s2 = await draftOk({ contactId: st.contactId, body: "2nd" }, staff.token);
    expect([(await step(s2.id, "discard", staff.token)).status, (await step(sr.id, "approve")).status]).toEqual([200, 200]);
    for (const b of [{ contactId, body: "   " }, { contactId, body: "x".repeat(5001) }, { contactId, body: "ok", subject: "two\nlines" },
      { contactId, body: "ok", subject: "x".repeat(201) }, { contactId: "nope", body: "ok" },
      { contactId, body: "ok", tenantId: h.b.tenantId }]) expectErr(await draft(b), 400, "ValidationFailed");
    const vr = await draftOk({ contactId, body: "ok" });
    expect([
      (await call(h.app, "POST", "/v1/inbox/replies", { token: h.a.token, body: { contactId, body: "ok" } })).status,
      (await step("nope", "approve")).status, (await step(vr.id, "approve", h.a.token, { note: "x" })).status,
      (await call(h.app, "POST", `/v1/inbox/replies/${vr.id}/discard`, { token: h.a.token, body: {} })).status,
      (await step(randomUUID(), "approve")).status]).toEqual([400, 400, 400, 400, 403]);
    const priv = await req({ notes: "Private to tenant A" });
    const pr = await draftOk({ contactId: priv.contactId, body: "A only" });
    expect([await allT(h.b.token), (await draft({ contactId: priv.contactId, body: "B" }, h.b.token)).status, await outbox(h.b),
      (await detailT(`c_${priv.contactId}`)).entries.flatMap((e) => (e.type === "reply" ? [e.reply] : []))]).toEqual([[], 403, [], [pr]]);
    expectErr(await get(`/v1/inbox/threads/c_${priv.contactId}`, h.b.token), 404, "NotFound");
    for (const a of ["approve", "discard"] as const) expectErr(await step(pr.id, a, h.b.token), 403, "Forbidden");
    const claimsA = await signedInMember(h.database, h.fixture, h.a.tenantId, "owner", { membership: false });
    expect((await get("/v1/inbox/threads", claimsA.token)).status).toBe(403);
  });
});
