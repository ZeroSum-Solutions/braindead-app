// data-export.md EX-1..EX-10: what an export holds, who can take one, and what leaves no trace.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EXPORT_COLUMNS, EXPORT_DAILY_LIMIT, EXPORT_FILES, EXPORT_START_ACTION, MESSAGE_SEND_REQUESTED, ORDER_REPLY_DRAFT_ACTION,
  type ExportCell, type ExportFile, type ExportPage,
} from "@zs/contracts";
import {
  ACTION_PERMISSIONS, agentActorId, approvalPolicy, approvedDispatch, createExportSession, directDispatch, inboundEmailActorId, seatActorId,
} from "../src/index.js";
import { cannotBeApproved } from "../src/approvals/index.js";
import { readExportPage } from "../src/export/reads.js";
import { eraseOrderReplies } from "../src/shopify/order-erasure.js";
import { DAY, HOUR, expectErr, holdLock, mkCmd, openTwoTenant, spyConsole, uid, waitForLock } from "./edge-helpers.js";

const START = Date.parse("2026-12-01T09:00:00.000Z"), MINUTE = 60_000;
const at = (min: number) => new Date(START + min * MINUTE), iso = (min: number) => at(min).toISOString();
/** Values the tables really hold beside exported ones; none may reach a file (EX-3). */
const SECRET = {
  payload: "zsMarkerActionPayload", result: "zsMarkerActionResult", approval: "browser/zsMarkerSecretRef", manage: "zsm1_zsMarkerManage",
  unsubscribe: "zsu1_zsMarkerUnsubscribe", key: "zsMarkerIdempotencyKey", provider: "zsMarkerProviderId", call: "CAzsMarkerCall",
  inbound: "zsMarkerInboundSubject", token: "zsMarkerTokenName",
};
type Row = Record<string, ExportCell>;
type Files = Record<ExportFile, Row[]>;

let env: Awaited<ReturnType<typeof openTwoTenant>>, m: Awaited<ReturnType<typeof env.members>>;
let A: Awaited<ReturnType<typeof seed>>, B: Awaited<ReturnType<typeof seed>>;
const xs = (actorId: string, tenantId = env.a) => createExportSession(env.deps(), { tenantId, actorId });
type Exports = ReturnType<typeof xs>;

async function readFile(s: Exports, id: string, file: ExportFile) {
  const items: Row[] = [], sizes: number[] = [];
  let after: string | null = null;
  do {
    const p: ExportPage = await s.readFile(id, file, after ? { after } : {});
    items.push(...p.items); sizes.push(p.items.length); after = p.nextAfter;
  } while (after);
  return { items, sizes };
}
async function readAll(s: Exports, id: string) {
  const out = {} as Files;
  for (const f of EXPORT_FILES) out[f] = (await readFile(s, id, f)).items;
  return out;
}
const byId = (rows: Row[], id: string) => rows.find((r) => r.id === id);
const freshTenant = async (name = "Fresh") => {
  const tenantId = uid();
  await env.exec("INSERT INTO tenants (tenant_id,name) VALUES ($1,$2)", [tenantId, name]);
  return { tenantId, owner: (await env.addMember(tenantId, "owner")).userId };
};
const insAction = async (
  t: string, actor: string, type: string, min: number,
  o: { payload?: unknown; result?: unknown; approval?: string | undefined; target?: string } = {},
) => {
  const id = uid();
  await env.exec("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,approval_reference,idempotency_key,result,created_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [t, id, actor, type, JSON.stringify({ tenantId: t, type: "contact", id: o.target ?? uid() }),
    JSON.stringify(o.payload ?? {}), o.approval ? JSON.stringify({ tenantId: t, id: o.approval }) : null, `${SECRET.key}:${id}`,
    JSON.stringify(o.result ?? {}), at(min)]);
  return id;
};

async function seed(t: string, owner: { userId: string; memberId: string }, staffId: string, tag: string) {
  const id = { mira: uid(), phoneOnly: uid(), pipeline: uid(), stage: uid(), deal: uid(), room: uid(), page: uid(), intake: uid(),
    linked: uid(), website: uid(), cancelled: uid(), draft: uid(), failed: uid(), sending: uid(), lapsed: uid(), sent: uid(), token: uid(),
    wonStage: uid(), wonDeal: uid(), bareDeal: uid(), known: uid(), knownIntake: uid(), byPhone: uid(), discarded: uid(), revoked: uid() };
  const mail = `${tag}-mira@example.test`, phone = tag === "xx" ? "+15555550101" : "+15555550202", by = owner.userId;
  await env.session(by, t).updateBusiness({ expectedRevision: 1, changes: {
    description: `${tag} jewelry shop`, services: [`${tag} repair`, `${tag} appraisal`], tone: `${tag} warm`,
    hours: { mon: { open: "09:00", close: "17:30" }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
    policies: [{ title: `${tag} refunds`, text: "Within 14 days" }], legalName: `${tag} LLC`,
    displayName: `${tag} Shop`, phoneE164: phone, timeZone: "America/New_York",
    postalAddress: { line1: `${tag} Main St 1`, line2: `${tag} Floor 2`, city: "Boston", region: "MA", postalCode: "02110", country: "US" },
  } }, uid());
  const q = (sql: string, ...p: unknown[]) => env.exec(sql, [t, ...p]);
  await q("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,e164_phone,created_at,updated_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$7),($1,$8,NULL,$9,$10,$6,$6)", id.mira, `${tag} Mira`, mail, phone, at(-600), at(-500),
  id.phoneOnly, `unset-${id.phoneOnly}@placeholder.invalid`, `${phone}9`);
  await q("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)"
    + " VALUES ($1,$2,'email','granted','form',$3),($1,$2,'sms','granted',$4,$3)", id.mira, at(-590), `twilio-voice:${SECRET.call}`);
  await q("INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,'unsubscribe','link',$3),"
    + "($1,'sms',$4,'stop','keyword',$3)", mail, at(-580), phone);
  await q("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,$3)", id.pipeline, `${tag} Sales`);
  await q("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,$4,0,'open'),"
    + "($1,$5,$3,'Won',1,'won')", id.stage, id.pipeline, `${tag} New`, id.wonStage);
  await q("INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at,value_minor,"
    + "currency,lead_source) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$7,125000,'USD','referral')",
  id.deal, id.mira, id.pipeline, id.stage, `${tag} ring`, at(-400));
  await q("INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at)"
    + " VALUES ($1,$2,$4,$5,$6,'Won',1,$8,$9),($1,$3,$4,$5,$7,'No value',1,$8,$8)",
  id.wonDeal, id.bareDeal, id.mira, id.pipeline, id.wonStage, id.stage, at(-390), at(-380));
  await q("INSERT INTO booking_resources (tenant_id,id,name,time_zone,slot_length_minutes,slot_step_minutes,buffer_before_minutes,"
    + "buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,$3,'America/New_York',30,30,0,0,0,60)",
  id.room, `${tag} Room`);
  await q("INSERT INTO booking_pages (tenant_id,id,title,created_at) VALUES ($1,$2,'Page',$3)", id.page, at(-600));
  await q("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,submitted_phone,notes,created_at)"
    + " VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
  id.intake, id.page, `${tag} Visitor`, `${tag}-visitor@example.test`, phone, `${tag} parking?`, at(-300));
  await q("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,status,contact_id,created_at)"
    + " VALUES ($1,$2,$3,'Typed',$4,'new_contact',$5,$6)", id.knownIntake, id.page, `${tag}-typed@example.test`, id.mira, at(-300));
  const book = (bid: string, min: number, cols = "", vals = "", ...p: unknown[]) =>
    q(`INSERT INTO bookings (tenant_id,id,resource_id,starts_at,ends_at,occupied_starts_at,occupied_ends_at,created_at${cols})`
      + ` VALUES ($1,$2,$3,$4,$5,$4,$5,$6${vals})`, bid, id.room, at(min), at(min + 30), at(-300), ...p);
  await book(id.linked, 600, ",outcome,outcome_set_at,outcome_set_by", ",'completed',$7,$8", at(-10), by);
  await book(id.website, 700, ",source,intake_item_id", ",'website',$7", id.intake);
  await book(id.cancelled, 800, ",status,cancelled_at,cancelled_by,cancel_reason", ",'cancelled',$7,$8,$9", at(-200), by, `${tag} no need`);
  await book(id.known, 900, ",source,intake_item_id", ",'website',$7", id.knownIntake);
  await book(id.byPhone, 1000);
  await q("INSERT INTO booking_contacts (tenant_id,booking_id,contact_id,linked_by) VALUES ($1,$2,$3,$4),($1,$5,$6,$4)",
    id.linked, id.mira, by, id.byPhone, id.phoneOnly);
  const reply = (rid: string, cols = "", vals = "", ...p: unknown[]) =>
    q(`INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,drafted_by,created_at${cols}) VALUES ($1,$2,$3,$4,$5,$6,$7${vals})`,
      rid, id.mira, `${tag} subject`, `${tag} body`, staffId, at(-100), ...p);
  await reply(id.draft);
  await reply(id.failed, ",status,approved_by,approved_at,settled_at", ",'failed',$8,$9,$10", by, at(-90), at(-80));
  await reply(id.sending, ",status,approved_by,approved_at", ",'approved',$8,$9", by, at(-90));
  await reply(id.discarded, ",status,discarded_by,discarded_at", ",'discarded',$8,$9", by, at(-70));
  // What a delivery holds beside its reason: signed links, a key and the provider's words.
  const deliver = async (replyId: string, approvalId: string | undefined, reason: string) => {
    const box = uid(), send = await insAction(t, by, "inbox.reply.send", -90, { approval: approvalId, payload: { replyId, note: SECRET.payload } });
    await q("INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at,processed_at)"
      + " VALUES ($1,$2,$3,'message.send_requested','{}',$4,$4)", box, send, at(-90));
    await q("INSERT INTO message_deliveries (tenant_id,id,outbox_id,message_id,channel,contact_id,action_id,subject,body,status,"
      + "next_attempt_at,idempotency_key,recipient_address,provider,request,last_error,final_reason,created_at,updated_at)"
      + " VALUES ($1,$2,$3,$4,'email',$5,$6,'s',$7,'dead',$8,$9,$10,'resend',$11,$12,$13,$8,$8)",
    uid(), box, replyId, id.mira, send, `https://api.example.test/manage/${SECRET.manage}`, at(-90), `${SECRET.key}:${replyId}`, mail,
    JSON.stringify({ text: SECRET.unsubscribe }), SECRET.provider, reason);
    return send;
  };
  const send = await deliver(id.failed, id.sent, "provider_rejected");
  await deliver(id.sending, undefined, "worker_error");
  const approval = (aid: string, type: string, target: string, payload: unknown, exp: number, cols = "", vals = "", ...p: unknown[]) =>
    q(`INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at${cols})`
      + ` VALUES ($1,$2,$3,'inbox_reply',$4,$5,$6,$7,$8,$9${vals})`,
    aid, type, target, JSON.stringify(payload), `${tag} ask`, staffId, at(-95), at(exp), ...p);
  await approval(id.lapsed, "browser.target.save", uid(), { secretRef: SECRET.approval, destination: SECRET.approval }, -10);
  await approval(id.sent, "inbox.reply.send", id.failed, { replyId: id.failed, destination: mail }, 9000,
    ",status,decided_by,decided_at,decision_note", ",'approved',$10,$11,$12", by, at(-90), `${tag} fine`);
  await approval(id.revoked, "crm.deal.create", uid(), {}, 9000, ",status,revoked_by,revoked_at,revoke_note", ",'revoked',$10,$11,$12",
    by, at(-60), `${tag} wrong price`);
  // Free payloads that look like a bound address: another action, a reply that does not exist, and a target that is no reply.
  const bait = { destination: SECRET.approval };
  await approval(uid(), "crm.deal.create", id.draft, bait, 9000);
  await approval(uid(), "inbox.reply.send", uid(), bait, 9000);
  await q("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,expires_at)"
    + " VALUES ($1,$2,'inbox.reply.send','contact',$3,$4,'Bait',$5,$6,$7)", uid(), id.failed, JSON.stringify(bait), staffId, at(-95), at(9000));
  await q("INSERT INTO automation_tokens (tenant_id,id,name,created_by,created_at) VALUES ($1,$2,$3,$4,$5)",
    id.token, SECRET.token, by, at(-50));
  const address = await env.one<{ id: string; handle: string }>("SELECT id,handle FROM inbound_email_addresses WHERE tenant_id=$1", [t]);
  await env.database.db.tenant(t, (tx) => tx.query("INSERT INTO inbound_emails (tenant_id,id,address_id,provider,provider_email_id,"
    + "from_address,subject,received_at,sender_key,created_at) VALUES ($1,$2,$3,'resend',$4,'someone@example.test',$5,$6,$7,$6)",
  [t, uid(), address.id, SECRET.provider, SECRET.inbound, at(-40), uid()]));
  const agent = await insAction(t, agentActorId(t), "calendar.google.connect", -30,
    { payload: { refreshTokenSealed: SECRET.payload }, result: { status: "active", token: SECRET.result } });
  const service = await insAction(t, inboundEmailActorId(t), "inbound.email.receive", -25);
  const seat = await insAction(t, seatActorId(t, "assistant"), "agent.task.complete", -22, { result: { status: "done" } });
  const gone = uid(), former = await insAction(t, gone, "contact.upsert", -20, { result: { preview: SECRET.result } });
  return { ...id, handle: address.handle, mail, phone, agent, seat, service, gone, former, send, member: `owner-${owner.memberId.slice(0, 8)}@example.com` };
}

beforeAll(async () => {
  env = await openTwoTenant(START);
  m = await env.members();
  A = await seed(env.a, m.owner, m.staff.userId, "xx");
  B = await seed(env.b, m.ownerB, uid(), "zz");
}, 120_000);
afterAll(async () => { vi.restoreAllMocks(); await env?.close(); });

describe("what an export holds (EX-1..EX-3, EX-7)", () => {
  let files: Files, other: Files, exportId: string, started: Awaited<ReturnType<Exports["start"]>>;
  beforeAll(async () => {
    started = await xs(m.owner.userId).start(uid()); exportId = started.actionId;
    files = await readAll(xs(m.owner.userId), exportId);
    const b = xs(m.ownerB.userId, env.b);
    other = await readAll(b, (await b.start(uid())).actionId);
  });

  it("holds exactly the listed columns, in every row of every file, and counts them at the start", () => {
    for (const f of EXPORT_FILES) {
      expect(files[f].length, f).toBeGreaterThan(0);
      for (const row of files[f]) expect(Object.keys(row), f).toEqual([...EXPORT_COLUMNS[f]]);
    }
    // The table of EX-2, written out: the saved files keep this order.
    expect(Object.values(EXPORT_COLUMNS).map((c) => c.join(" "))).toEqual([
      "id name email phone emailConsent emailConsentSource emailConsentAt smsConsent smsConsentSource smsConsentAt emailStopped"
        + " smsStopped createdAt updatedAt",
      "id contactId contactName title pipeline stage stageOutcome valueMinor currency leadSource wonAt createdAt updatedAt",
      "id resource timeZone startsAt endsAt status source outcome customerContactId customerName customerEmail customerPhone"
        + " customerNotes cancelledAt cancelReason createdAt",
      "id contactId contactName channel subject body status draftedBy approvedBy createdAt approvedAt discardedAt settledAt failureReason",
      "fact label value setBy setAt",
      "id actionType targetType targetId summary status requestedBy requestedAt expiresAt decidedBy decidedAt decisionNote revokedBy"
        + " revokedAt revokeNote sendTo executedActionId",
      "id createdAt actionType actor targetType targetId approvalId approvalStatus outcome",
    ]);
    expect(started.result.rows).toEqual(Object.fromEntries(EXPORT_FILES.map((f) => [f, files[f].length])));
  });

  it("holds the business's own records", () => {
    expect(byId(files.contacts, A.mira)).toEqual({ id: A.mira, name: "xx Mira", email: A.mail, phone: A.phone,
      emailConsent: "granted", emailConsentSource: "form", emailConsentAt: iso(-590),
      smsConsent: "granted", smsConsentSource: "twilio-voice", smsConsentAt: iso(-590),
      emailStopped: "unsubscribe", smsStopped: "stop", createdAt: iso(-600), updatedAt: iso(-500) });
    expect(byId(files.contacts, A.phoneOnly)).toMatchObject({ name: null, email: null, phone: `${A.phone}9`, emailConsent: null });
    expect(byId(files.deals, A.deal)).toEqual({ id: A.deal, contactId: A.mira, contactName: "xx Mira", title: "xx ring", pipeline: "xx Sales",
      stage: "xx New", stageOutcome: "open", valueMinor: 125000, currency: "USD", leadSource: "referral", wonAt: null,
      createdAt: iso(-400), updatedAt: iso(-400) });
    expect([A.wonDeal, A.bareDeal].map((id) => byId(files.deals, id))).toMatchObject([{ stageOutcome: "won", wonAt: iso(-380) },
      { stageOutcome: "open", wonAt: null, valueMinor: null, currency: null, leadSource: null }]);
    expect(byId(files.bookings, A.linked)).toEqual({ id: A.linked, resource: "xx Room", timeZone: "America/New_York",
      startsAt: iso(600), endsAt: iso(630), status: "confirmed", source: "owner", outcome: "completed", customerContactId: A.mira,
      customerName: "xx Mira", customerEmail: A.mail, customerPhone: A.phone, customerNotes: null, cancelledAt: null,
      cancelReason: null, createdAt: iso(-300) });
    expect(byId(files.bookings, A.website)).toMatchObject({ source: "website", customerContactId: null, customerName: "xx Visitor",
      customerEmail: "xx-visitor@example.test", customerPhone: A.phone, customerNotes: "xx parking?" });
    // A visitor who became a contact is shown as that contact; a placeholder address is not an email address.
    expect(byId(files.bookings, A.known)).toMatchObject(
      { source: "website", customerContactId: A.mira, customerName: "xx Mira", customerEmail: A.mail, customerPhone: A.phone });
    expect(byId(files.bookings, A.byPhone)).toMatchObject(
      { outcome: null, customerContactId: A.phoneOnly, customerName: null, customerEmail: null, customerPhone: `${A.phone}9` });
    expect(byId(files.bookings, A.cancelled)).toMatchObject({ status: "cancelled", cancelledAt: iso(-200), cancelReason: "xx no need" });
    const staffMail = `staff-${m.staff.memberId.slice(0, 8)}@example.com`;
    expect(byId(files.replies, A.draft)).toMatchObject({ status: "draft", draftedBy: staffMail, approvedBy: null, failureReason: null });
    expect(byId(files.replies, A.failed)).toEqual({ id: A.failed, contactId: A.mira, contactName: "xx Mira", channel: "email",
      subject: "xx subject", body: "xx body", status: "failed", draftedBy: staffMail, approvedBy: A.member, createdAt: iso(-100),
      approvedAt: iso(-90), discardedAt: null, settledAt: iso(-80), failureReason: "provider_rejected" });
    // A dead delivery that may still be retried: the reply has not failed, so the file gives no reason.
    expect(byId(files.replies, A.sending)).toMatchObject({ status: "approved", settledAt: null, failureReason: null });
    expect(byId(files.replies, A.discarded)).toMatchObject({ status: "discarded", discardedAt: iso(-70), approvedAt: null });
    expect(byId(files.approvals, A.lapsed)).toMatchObject(
      { actionType: "browser.target.save", status: "expired", sendTo: null, executedActionId: null });
    expect(byId(files.approvals, A.sent)).toEqual({ id: A.sent, actionType: "inbox.reply.send", targetType: "inbox_reply",
      targetId: A.failed, summary: "xx ask", status: "approved", requestedBy: staffMail, requestedAt: iso(-95), expiresAt: iso(9000),
      decidedBy: A.member, decidedAt: iso(-90), decisionNote: "xx fine", revokedBy: null, revokedAt: null, revokeNote: null,
      sendTo: A.mail, executedActionId: A.send });
    expect(byId(files.approvals, A.revoked)).toMatchObject(
      { status: "revoked", decidedBy: null, revokedBy: A.member, revokedAt: iso(-60), revokeNote: "xx wrong price" });
    // Only the address a real reply was bound to leaves an approval's payload.
    expect(files.approvals.filter((r) => r.id !== A.sent).map((r) => r.sendTo)).toEqual([null, null, null, null, null]);
  });

  it("lists every company fact that is set, with who set it and when", () => {
    const days = ["tue", "wed", "thu", "fri", "sat", "sun"].map((d) => ["hours", d, "closed"]);
    expect(files["company-facts"].map((r) => [r.fact, r.label, r.value])).toEqual([
      ["displayName", null, "xx Shop"], ["legalName", null, "xx LLC"], ["phone", null, A.phone], ["timeZone", null, "America/New_York"],
      ["currency", null, "USD"], ["address", "line1", "xx Main St 1"], ["address", "line2", "xx Floor 2"], ["address", "city", "Boston"],
      ["address", "region", "MA"], ["address", "postalCode", "02110"], ["address", "country", "US"],
      ["description", null, "xx jewelry shop"], ["tone", null, "xx warm"], ["service", null, "xx repair"], ["service", null, "xx appraisal"],
      ["hours", "mon", "09:00-17:30"], ...days, ["policy", "xx refunds", "Within 14 days"]]);
    const marked = files["company-facts"].filter((r) => r.setBy !== null);
    expect(new Set(marked.map((r) => r.fact))).toEqual(
      new Set(["displayName", "timeZone", "description", "tone", "service", "hours", "policy"]));
    for (const r of marked) expect([r.setBy, r.setAt]).toEqual([A.member, iso(0)]);
  });

  it("holds the redacted action log, the export's own row included", () => {
    expect(byId(files.actions, exportId)).toEqual({ id: exportId, createdAt: iso(0), actionType: EXPORT_START_ACTION, actor: A.member,
      targetType: "tenant", targetId: env.a, approvalId: null, approvalStatus: null, outcome: "done" });
    expect(byId(files.actions, A.send)).toMatchObject({ approvalId: A.sent, approvalStatus: "approved" });
    expect([A.agent, A.seat, A.service, A.former].map((id) => byId(files.actions, id))).toMatchObject(
      [{ actor: "agent:inquiry_followup", outcome: "active" }, { actor: "seat:assistant" }, { actor: "system:inbound_email" }, { actor: A.gone }]);
  });

  it("holds no secret, token or signed link that the same tables carry", async () => {
    const text = JSON.stringify(files);
    for (const [name, value] of Object.entries({ ...SECRET, handle: A.handle })) expect(text, name).not.toContain(value);
    // The markers are really stored, so the check above can fail.
    const stored = JSON.stringify(await Promise.all(["actions", "approvals", "message_deliveries", "inbound_emails", "automation_tokens",
      "crm_contact_consent"].map((t) => env.rows(`SELECT * FROM ${t} WHERE tenant_id=$1`, [env.a]))));
    for (const [name, value] of Object.entries(SECRET)) expect(stored, name).toContain(value);
  });

  it("holds no other tenant's row, by query and by row level security", async () => {
    const mine = JSON.stringify(files), theirs = JSON.stringify(other);
    for (const v of [env.b, "zz ", "zz-", ...Object.values(B)]) expect(mine).not.toContain(v);
    for (const v of [env.a, "xx ", "xx-", ...Object.values(A)]) expect(theirs).not.toContain(v);
    expect([mine.includes("xx Mira"), theirs.includes("zz Mira")]).toEqual([true, true]);
    // The same reads told to use tenant B's ID inside tenant A's transaction, as the runtime role.
    const page = (file: ExportFile) => env.database.db.tenant(env.a, (tx) => readExportPage(tx, env.b, file, { after: null, until: at(1) }, at(1)));
    for (const f of EXPORT_FILES) if (f !== "company-facts") expect((await page(f)).items, f).toEqual([]);
    await expectErr(page("company-facts"), "NotFound");
  });

  it("pages in ID order without a gap or a repeat, and leaves out what came after the start", async () => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId);
    const add = (n: number, min: number) => env.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,"
      + "updated_at) SELECT $1,g.id,'P',g.id||'@example.test',$3,$3 FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,$2::int)) g",
    [tenantId, n, at(min)]);
    await add(1000, -5); await add(1, 0);
    await env.exec("INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)"
      + " SELECT $1,g.id,$2,'x.bulk',jsonb_build_object('tenantId',$1::uuid,'type','contact','id',g.id),'{}',g.id::text,'{}',"
      + "$3::timestamptz-random()*interval '1 hour' FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,600)) g",
    [tenantId, owner, at(0)]);
    await env.exec("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,"
      + "expires_at) VALUES ($1,$2,'crm.deal.create','contact',$2,'{}','Lapses during the export',$3,$4,$5)",
    [tenantId, uid(), owner, at(-5), at(5)]);
    const { actionId, result } = await s.start(uid());
    await add(300, 5);
    const late = await insAction(tenantId, owner, "x.late", 5);
    try {
      env.clk.now = START + 10 * MINUTE;
      const { items, sizes } = await readFile(s, actionId, "contacts"), ids = items.map((r) => r.id as string);
      expect([result.rows.contacts, new Set(ids).size, sizes]).toEqual([1001, 1001, [500, 500, 1]]);
      expect(ids).toEqual([...ids].sort());
      expect(items.some((r) => r.createdAt === iso(5))).toBe(false);
      const log = await readFile(s, actionId, "actions"), logIds = log.items.map((r) => r.id as string);
      expect([result.rows.actions, log.sizes, new Set(logIds).size, logIds.includes(late)]).toEqual([601, [500, 101], 601, false]);
      expect(logIds).toEqual([...logIds].sort());
      // A standing is the one at the read, not at the start.
      expect((await s.readFile(actionId, "approvals", {})).items).toMatchObject([{ status: "expired" }]);
    } finally { env.clk.now = START; }
    await expectErr(s.readFile(actionId, "contacts", { after: "nope" }), "ValidationFailed");
    await expectErr(s.readFile(actionId, "payloads", {}), "ValidationFailed");
  });
});

describe("records that change after they were written (EX-7)", () => {
  it("holds an erased order reply without its words, and a send the owner stopped as not sent", async () => {
    const { tenantId: t, owner } = await freshTenant(), agent = agentActorId(t), order = { id: "987654321", number: "#ZS1042" };
    const [contact, erased, ask, held, sent, connection] = [uid(), uid(), uid(), uid(), uid(), uid()];
    await env.exec("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at)"
      + " VALUES ($1,$2,'Mira','mira@example.test',$3,$3)", [t, contact, at(-100)]);
    await env.exec("INSERT INTO inbox_replies (tenant_id,id,contact_id,subject,body,drafted_by,created_at,status,approved_by,approved_at)"
      + " VALUES ($1,$2,$3,'About your order',$4,$5,$6,'draft',NULL,NULL),($1,$7,$3,'Hello','Still there?',$8,$6,'approved',$5,$6)",
    [t, erased, contact, `Your order ${order.number} has shipped.`, owner, at(-90), held, agent]);
    const approval = (id: string, reply: string, summary: string, status: string, by: string | null) => env.exec("INSERT INTO approvals (tenant_id,id,action_type,"
      + "target_type,target_id,payload,summary,requested_by,requested_at,expires_at,status,decided_by,decided_at)"
      + " VALUES ($1,$2,'inbox.reply.send','inbox_reply',$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [t, id, reply, JSON.stringify({ replyId: reply, destination: "mira@example.test" }), summary, owner, at(-90), at(9000),
      status, by, by && at(-80)]);
    await approval(ask, erased, `Send ${order.number}`, "pending", null);
    await approval(sent, held, "Send it", "approved", owner);
    await insAction(t, owner, ORDER_REPLY_DRAFT_ACTION, -90, { target: erased, payload: { replyId: erased, contactId: contact, orderNumber: order.number },
      result: { replyId: erased, approvalId: ask, matched: true, connectionId: connection, orderId: order.id } });
    const send = await insAction(t, owner, "inbox.reply.send", -80, { target: held, approval: sent });
    await env.exec("INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6)", [t, uid(), send,
      MESSAGE_SEND_REQUESTED, JSON.stringify({ messageId: held, contactId: contact, channel: "email", subject: "Hello", body: "Still there?" }), at(-80)]);

    const s = xs(owner, t), id = (await s.start(uid())).actionId;
    expect(JSON.stringify(await readAll(s, id))).toContain(order.number);
    await env.service((tx) => eraseOrderReplies(tx, { connections: [{ tenant_id: t, id: connection }], customer: null }, at(0)));
    expect((await env.session(owner, t).stopAgents({}, uid())).result).toMatchObject({ heldSends: 1 });

    // The same export, read again: it never kept a copy of the words.
    const files = await readAll(s, id), text = JSON.stringify(files);
    for (const word of [order.number, order.id, "has shipped", connection]) expect(text, word).not.toContain(word);
    expect(byId(files.replies, erased)).toMatchObject({ body: "[erased]", status: "discarded", contactName: "Mira" });
    expect(byId(files.approvals, ask)).toMatchObject({ status: "revoked", revokedBy: "system:shopify_order_erasure", revokedAt: iso(0) });
    expect(byId(files.replies, held)).toMatchObject({ status: "approved", draftedBy: "agent:inquiry_followup", settledAt: null, failureReason: null });
  });
});

describe("the trace (EX-4, EX-10)", () => {
  it("records counts and instants only, in the action, the outbox and the log", async () => {
    const logs = spyConsole(), s = xs(m.ownerB.userId, env.b), { actionId, result } = await s.start(uid());
    await readAll(s, actionId); vi.restoreAllMocks();
    expect(result).toEqual({ startedAt: iso(0), expiresAt: iso(60), rows: expect.any(Object) });
    expect([Object.keys(result.rows).sort(), Object.values(result.rows).every(Number.isInteger), logs])
      .toEqual([[...EXPORT_FILES].sort(), true, []]);
    const row = await env.one("SELECT payload,result,target FROM actions WHERE tenant_id=$1 AND id=$2", [env.b, actionId]);
    expect(row).toEqual({ payload: {}, result, target: { tenantId: env.b, type: "tenant", id: env.b } });
    expect(await env.rows("SELECT event_type,payload FROM outbox WHERE tenant_id=$1 AND action_id=$2", [env.b, actionId])).toEqual([
      { event_type: EXPORT_START_ACTION, payload: { actionId, actionType: EXPORT_START_ACTION, target: row.target, result } }]);
  });
});

describe("who can export (EX-5, EX-6)", () => {
  it("refuses staff, an outsider and another tenant's owner, for a start and for a running export", async () => {
    const { tenantId, owner } = await freshTenant(), { actionId } = await xs(owner, tenantId).start(uid());
    const staff = (await env.addMember(tenantId, "staff")).userId;
    for (const actor of [staff, uid(), m.owner.userId]) {
      await expectErr(xs(actor, tenantId).start(uid()), "TenantDenied");
      await expectErr(xs(actor, tenantId).readFile(actionId, "contacts", {}), "TenantDenied");
    }
    // Another tenant's owner in their own business, and another owner of the same one.
    await expectErr(xs(m.owner.userId).readFile(actionId, "contacts", {}), "NotFound");
    await expectErr(xs((await env.addMember(tenantId, "owner")).userId, tenantId).readFile(actionId, "contacts", {}), "NotFound");
    // Another action of the same owner is not an export.
    const plain = await env.session(owner, tenantId).upsertContact({ displayName: "Other", email: "other@example.test" }, uid());
    await expectErr(xs(owner, tenantId).readFile(plain.actionId, "contacts", {}), "NotFound");
    expect(await env.cnt("actions", "tenant_id=$1 AND action_type=$2", [tenantId, EXPORT_START_ACTION])).toBe(1);
  });

  it.each(["made staff", "removed"])("refuses a replay and every page once the owner is %s", async (how) => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId), key = uid(), first = await s.start(key);
    expect(await s.start(key)).toEqual(first);
    expect((await s.readFile(first.actionId, "actions", {})).items).toHaveLength(1);
    await env.exec(how === "removed" ? "DELETE FROM tenant_members WHERE tenant_id=$1 AND user_id=$2"
      : "UPDATE tenant_members SET role='staff' WHERE tenant_id=$1 AND user_id=$2", [tenantId, owner]);
    await expectErr(s.start(key), "TenantDenied");
    for (const f of EXPORT_FILES) await expectErr(s.readFile(first.actionId, f, {}), "TenantDenied");
  });

  it("makes a page wait for a demotion in progress, and then refuses it", async () => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId), { actionId } = await s.start(uid());
    const lock = await holdLock(env.service, "WITH l AS (SELECT pg_advisory_xact_lock(hashtextextended($2,0))) UPDATE tenant_members"
      + " SET role='staff' FROM l WHERE tenant_id=$1", [tenantId, `tenant-members:${tenantId}`]);
    const page = s.readFile(actionId, "contacts", {}).then((v) => v, (e: unknown) => e);
    try { await waitForLock(env.database.pool, lock.pid); } finally { lock.release(); await lock.done; }
    expect(await page).toMatchObject({ code: "TenantDenied" });
  });

  it("cannot start through an approval, an agent, a worker or a token", async () => {
    const { tenantId, owner } = await freshTenant(), staff = (await env.addMember(tenantId, "staff")).userId;
    expect([ACTION_PERMISSIONS[EXPORT_START_ACTION], cannotBeApproved(EXPORT_START_ACTION),
      approvalPolicy(EXPORT_START_ACTION, ACTION_PERMISSIONS)]).toEqual(["export", true, null]);
    for (const actor of [owner, staff]) await expectErr(env.session(actor, tenantId).requestApproval(
      { action: { actionType: EXPORT_START_ACTION, target: { type: "tenant", id: tenantId }, payload: {} }, summary: "Export" }, uid()),
    "ValidationFailed");
    // A row written past that check still does not run, even for the owner who approved it.
    const approvalId = uid();
    await env.exec("INSERT INTO approvals (tenant_id,id,action_type,target_type,target_id,payload,summary,requested_by,requested_at,"
      + "expires_at,status,decided_by,decided_at) VALUES ($1,$2,$3,'tenant',$1,'{}','Export',$4,$5,$6,'approved',$4,$5)",
    [tenantId, approvalId, EXPORT_START_ACTION, owner, at(-1), at(600)]);
    await expectErr(approvedDispatch(env.deps(), tenantId, owner)(approvalId), "TenantDenied");
    // An actor who is not an owner is refused even where the caller's own check lets the action through.
    for (const actor of [agentActorId(tenantId), uid(), staff]) await expectErr(directDispatch(env.deps(), tenantId, actor,
      async () => undefined)(mkCmd(tenantId, EXPORT_START_ACTION, "tenant", tenantId, {})), "TenantDenied");
    expect(await env.cnt("actions", "tenant_id=$1", [tenantId])).toBe(0);
  });

  it("refuses a target that is not the caller's own tenant, and any payload", async () => {
    const run = directDispatch(env.deps(), env.a, m.owner.userId, async () => undefined);
    await expectErr(run(mkCmd(env.a, EXPORT_START_ACTION, "tenant", env.b, {})), "TenantDenied");
    await expectErr(run(mkCmd(env.b, EXPORT_START_ACTION, "tenant", env.b, {})), "TenantDenied");
    await expectErr(run(mkCmd(env.a, EXPORT_START_ACTION, "contact", env.a, {})), "ValidationFailed");
    await expectErr(run(mkCmd(env.a, EXPORT_START_ACTION, "tenant", env.a, { files: ["contacts"] })), "ValidationFailed");
  });
});

describe("limits, expiry and a read-only plan (EX-6, EX-8, EX-9)", () => {
  it("allows five starts in 24 hours for all owners together, and a replay costs none", async () => {
    const { tenantId, owner } = await freshTenant(), second = (await env.addMember(tenantId, "owner")).userId, key = uid();
    const first = await xs(owner, tenantId).start(key), full = (who: string) =>
      expectErr(xs(who, tenantId).start(uid()), "Conflict", "export_limit");
    try {
      env.clk.now = START + HOUR;
      for (let i = 1; i < EXPORT_DAILY_LIMIT; i += 1) await xs(i % 2 ? second : owner, tenantId).start(uid());
      await full(owner); await full(second);
      expect(await xs(owner, tenantId).start(key)).toEqual(first);
      expect(await env.cnt("outbox", "tenant_id=$1", [tenantId])).toBe(EXPORT_DAILY_LIMIT);
      await xs(m.ownerB.userId, env.b).start(uid()); // Another tenant keeps its own count.
      env.clk.now = START + DAY - 1; await full(owner);
      env.clk.now = START + DAY; await xs(owner, tenantId).start(uid()); await full(owner);
    } finally { env.clk.now = START; }
  });

  it("makes a start wait for another one in progress, so both cannot take the last place", async () => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId);
    for (let i = 1; i < EXPORT_DAILY_LIMIT; i += 1) await s.start(uid());
    // The other start: it holds the export lock and has written its action, but has not committed.
    const other = await holdLock(env.service, "WITH l AS (SELECT pg_advisory_xact_lock(hashtextextended($2,0))) INSERT INTO actions"
      + " (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)"
      + " SELECT $1,$3,$4,$5,'{}','{}','other','{}',$6 FROM l",
    [tenantId, `tenant-export:${tenantId}`, uid(), owner, EXPORT_START_ACTION, at(0)]);
    const mine = s.start(uid()).then((v) => v, (e: unknown) => e);
    try { await waitForLock(env.database.pool, other.pid); } finally { other.release(); await other.done; }
    expect(await mine).toMatchObject({ code: "Conflict", details: { reason: "export_limit" } });
    expect(await env.cnt("actions", "tenant_id=$1", [tenantId])).toBe(EXPORT_DAILY_LIMIT);
  });

  it("counts and dates a start from the time after its wait, not before it", async () => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId);
    for (let i = 0; i < EXPORT_DAILY_LIMIT; i += 1) await s.start(uid());
    const lock = await holdLock(env.service, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-export:${tenantId}`]);
    try {
      env.clk.now = START + DAY - 1;
      const mine = s.start(uid()).then((v) => v, (e: unknown) => e);
      try { await waitForLock(env.database.pool, lock.pid); env.clk.now = START + DAY; } finally { lock.release(); await lock.done; }
      expect(await mine).toMatchObject({ result: { startedAt: iso(1440), expiresAt: iso(1500) } });
      expect(await env.one("SELECT max(created_at) AS at FROM actions WHERE tenant_id=$1", [tenantId])).toEqual({ at: at(1440) });
    } finally { env.clk.now = START; }
  });

  it("stops answering pages an hour after the start", async () => {
    const { tenantId, owner } = await freshTenant(), s = xs(owner, tenantId), { actionId } = await s.start(uid());
    try {
      env.clk.now = START + HOUR - 1;
      expect((await s.readFile(actionId, "actions", {})).items).toHaveLength(1);
      env.clk.now = START + HOUR;
      for (const f of EXPORT_FILES) await expectErr(s.readFile(actionId, f, {}), "Conflict", "export_expired");
    } finally { env.clk.now = START; }
  });

  it("works while billing has made the business read-only", async () => {
    const { tenantId, owner } = await freshTenant("Lapsed"), s = xs(owner, tenantId), hub = env.session(owner, tenantId);
    await hub.upsertContact({ displayName: "Kept", email: "kept@example.test" }, uid());
    await env.exec("INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at) "
      + "VALUES ($1,'solo','month','canceled',$2,$2,$2)", [tenantId, at(-1)]);
    await expectErr(hub.upsertContact({ displayName: "New", email: "new@example.test" }, uid()), "Conflict", "plan_read_only");
    const files = await readAll(s, (await s.start(uid())).actionId);
    expect([files.contacts.map((r) => r.name), files.actions.length]).toEqual([["Kept"], 2]);
  });
});
