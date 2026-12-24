// Templated agent kinds and standing approval (G-19..G-21, A-15, A-16, B-43..B-46) under zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionError, companyFactsForPrompt, NOT_KNOWN, type TemplatedKind } from "@zs/contracts";
import {
  agentActorId, createBookingLinkProvider, createFakeProvider, createFakeTextModel, createTemplateSession,
  createTemplatedAgents, dueKindTenants, FAKE_MODEL_ID, FAKE_MODEL_PRICES, worstCase, type TemplatedAgents,
} from "../src/index.js";
import { suggestionRequest } from "../src/templates/suggest.js";
import { readCompanyFacts } from "../src/business/facts.js";
import { loadBookingFact, templatedSettings } from "../src/templates/send.js";
import { controlsFromRow } from "../src/agents/controls.js";
import { holdLock, waitForLock } from "./edge-helpers.js";
import { createTestEnv, DAY_MS, expectErr, HOUR_MS, makeDeliveryWorker, type TestEnv } from "./kit.js";

const START = Date.parse("2026-11-02T00:00:00.000Z");
const REM = "appointment_reminder" as const, REV = "review_request" as const;
const LINK = "https://book.example.test/book/abc123", REV_URL = "https://reviews.example.test/halden";
const REM_BODY = "Hi {customer_first_name}, see you {booking_start_local} at {business_name}. Change it: {booking_link}";
const REV_BODY = "Hi {customer_first_name}, thanks for visiting {business_name}. Review us: {review_link}";
const SUBJ_SC = "tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId' IN "
  + "(SELECT message_id::text FROM agent_decisions WHERE tenant_id=$1 AND subject_id=$2)";

let env: TestEnv, resourceId: string, owner: string, staff: string, ownerB: string, period = 0;
const modelCalls: unknown[] = [];
const provider = createFakeProvider({ clock: { now: () => new Date(env?.getNow() ?? START) } });
const s = (actor = owner, t = env.a) => env.session(t, actor);
const tpl = (actor = owner, t = env.a) => createTemplateSession(env.deps(), { tenantId: t, actorId: actor });
const agents = (suggest = true): TemplatedAgents => createTemplatedAgents(env.deps(), {
  maxCandidatesPerRun: 20, bookingLink: async () => LINK,
  ...(suggest ? { suggestion: { model: createFakeTextModel("no_personal_data", (req) => (modelCalls.push(req.input), {
    subject: "Your visit with {business_name}", body: (req.input as { kind?: string }).kind === "review_request"
      ? "Hi {customer_first_name}, how was {business_name}? {review_link}"
      : "Hi {customer_first_name}, see you {booking_start_local}. {booking_link}" })) } } : {}),
});
const worker = () => makeDeliveryWorker(env, provider, { workerId: "templates", report: () => undefined });
const runNow = (kind: TemplatedKind) => agents().runForMember({ tenantId: env.a, actorId: owner }, kind, {}, randomUUID());
const sendEv = (...ids: string[]) => env.rows<{ payload: { body: string; subject: string | null; messageId: string;
  channel: string; purpose: string } }>(
  "SELECT o.payload FROM outbox o WHERE o.tenant_id=$1 AND o.event_type='message.send_requested' AND o.payload->>'messageId' IN "
  + "(SELECT d.message_id::text FROM agent_decisions d WHERE d.tenant_id=$1 AND d.subject_id=ANY($2::uuid[]) AND d.message_id IS NOT NULL)",
  [env.a, ids]);
const deliv = async (id: string) => (await env.rows<{ status: string; final_reason: string | null }>(
  "SELECT md.status, md.final_reason FROM message_deliveries md WHERE md.tenant_id=$1 AND md.message_id IN "
  + "(SELECT d.message_id FROM agent_decisions d WHERE d.tenant_id=$1 AND d.subject_id=$2 AND d.message_id IS NOT NULL)", [env.a, id]))[0];
const tamper = (bid: string, f: string, v: string) => env.service((tx) => tx.query(
  `UPDATE outbox SET payload=jsonb_set(payload, ARRAY[$3::text], to_jsonb($4::text)) WHERE ${SUBJ_SC}`, [env.a, bid, f, v]));
const withClk = async (at: number, fn: () => Promise<unknown>) => {
  const prev = env.getNow();
  env.setNow(at);
  try { await fn(); } finally { env.setNow(prev); }
};
const mark = (id: string, at: Date, outcome: "completed" | "no_show") =>
  withClk(at.getTime() + HOUR_MS, () => s(staff).setBookingOutcome(id, { outcome }, randomUUID()));
const cancelAt = (id: string, at: Date) => withClk(at.getTime() + HOUR_MS / 2, () => s(staff).cancelBooking(id, {}, randomUUID()));
const booked = async (o: { hour?: number; email?: string | null; consent?: "granted" | "denied" | null;
  consentSource?: string; base?: number; contactId?: string; outcome?: "completed" | "no_show" } = {}) => {
  if (o.base === undefined) period += 1;
  const base = o.base ?? START + period * 40 * DAY_MS, startsAt = new Date(base + (o.hour ?? 10) * HOUR_MS);
  env.setNow(base + 8 * HOUR_MS);
  const bookingId = (await s(staff).createBooking({ resourceId, startsAt: startsAt.toISOString() }, randomUUID())).result.id;
  const email = o.email === undefined ? `g-${randomUUID().slice(0, 8)}@haldenrowe.example` : o.email;
  const contactId = o.contactId ?? (await s(staff).upsertContact(
    { displayName: "Ana Ruiz", ...(email ? { email } : { phone: "+15555550123" }) }, randomUUID())).result.contact.id;
  await s(staff).linkBookingContact(bookingId, { contactId, expectedRevision: 0 }, randomUUID());
  if (o.consent && !o.contactId) await env.service((tx) => tx.query(
    "INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) "
    + "VALUES ($1,$2,'email'::crm_consent_channel,$3,$4,$5)",
    [env.a, contactId, o.consent, o.consentSource ?? "test", new Date(env.getNow())]));
  if (o.outcome) await mark(bookingId, startsAt, o.outcome);
  return { bookingId, contactId, startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS), base };
};
const ended = async (o: Parameters<typeof booked>[0] = {}) => {
  const b = await booked(o);
  env.setNow(b.endsAt.getTime() + 26 * HOUR_MS);
  return b;
};
const enable = async (kind: TemplatedKind, o: { config?: Record<string, unknown>; quiet?: [number, number]; cost?: number } = {}) => {
  const st = await s().getAgentKindStatus(kind);
  if (st.killed) await s().resumeAgentKind(kind, {}, randomUUID());
  const fr = await s().getAgentKindStatus(kind);
  return s().updateAgentKindSettings(kind, { enabled: true, quietStartMinute: o.quiet?.[0] ?? 0, quietEndMinute: o.quiet?.[1] ?? 0,
    timeZone: "UTC", maxCostMicrosPerDay: o.cost ?? 1_000_000,
    config: o.config ?? (kind === "review_request" ? { reviewUrl: REV_URL } : {}), expectedRevision: fr.revision }, randomUUID());
};
const write = async (kind: TemplatedKind, o: { body?: string; channel?: "email" | "sms"; timingHours?: number } = {}) => {
  const st = await tpl().getTemplate(kind), ch = o.channel ?? "email";
  return tpl().createRevision(kind, { expectedRevision: st.currentRevision, channel: ch,
    subject: ch === "sms" ? null : "A note from {business_name}",
    body: o.body ?? (kind === "appointment_reminder" ? REM_BODY : REV_BODY), timingHours: o.timingHours ?? 24 }, randomUUID());
};
const approve = async (kind: TemplatedKind, expiresInMinutes?: number) => {
  const r = (await tpl().getTemplate(kind)).revisions[0]!;
  return tpl().approveTemplate(kind, { revision: r.revision, contentDigest: r.contentDigest,
    ...(expiresInMinutes !== undefined ? { expiresInMinutes } : {}) }, randomUUID());
};
const ready = async (kind: TemplatedKind, o: Parameters<typeof enable>[1] = {},
  w: Parameters<typeof write>[1] = {}, exp?: number) => {
  await write(kind, w);
  const ap = await approve(kind, exp);
  await enable(kind, o);
  return ap;
};
const bRun = async (kind: TemplatedKind, o: Parameters<typeof booked>[0] = {}, en: Parameters<typeof enable>[1] = {}) =>
  ({ b: await booked(o), ap: await ready(kind, en), run: await runNow(kind) });
const revAt = async (b: { endsAt: Date }) =>
  (env.setNow(b.endsAt.getTime() + 26 * HOUR_MS), await ready(REV), runNow(REV));
const wRun = async () => (env.advance(60_000), worker().runOnce());
const queueDuring = async (bid: string, sql: string, params: unknown[]) => {
  let rel!: () => void, held!: () => void;
  const gate = new Promise<void>((r) => { rel = r; }), wait = new Promise<void>((r) => { held = r; });
  const chg = env.service(async (tx) => { await tx.query(sql, [env.a, bid, ...params]); held(); await gate; });
  await wait;
  let done = false;
  const run = runNow("review_request").finally(() => { done = true; });
  await new Promise((r) => setTimeout(r, 500));
  const waited = !done;
  rel();
  await chg;
  return { waited, result: await run };
};

beforeAll(async () => {
  env = await createTestEnv("2026-11-02T00:00:00.000Z");
  resourceId = await env.seedResource(env.a);
  owner = (await env.addMember(env.a, "owner")).userId;
  staff = (await env.addMember(env.a, "staff")).userId;
  ownerB = (await env.addMember(env.b, "owner")).userId;
  await env.credit(env.a, 100_000);
});
afterAll(async () => { await env?.close(); });

describe("templated agents & standing approvals (G-15..G-21, A-15, A-16, B-43..B-46)", () => {
  it("holds a queued reminder when the tenant's agents are stopped, and queues no other (G-28)", async () => {
    const off = await booked({ hour: 9 }), b = await booked({ base: off.base });
    await ready(REM); await runNow(REM); const other = await booked({ base: b.base, hour: 11 });
    const [msg, gone] = await Promise.all([b, off].map(async (x) => (await sendEv(x.bookingId))[0]!.payload.messageId));
    const stopped = (await s(staff).stopAgents({}, randomUUID())).result, sent = provider.calls.length;
    expect(stopped).toMatchObject({ heldSends: 2, uncertainSends: 0 });
    await wRun(); await wRun(); expect(provider.calls).toHaveLength(sent);
    await expect(runNow(REM)).resolves.toMatchObject({ status: "stopped", stopReason: "tenant_killed" });
    expect(await sendEv(other.bookingId)).toHaveLength(0);
    await s().resumeAgents({ expectedRevision: stopped.revision }, randomUUID()); await wRun(); expect(provider.calls).toHaveLength(sent);
    // A reminder is worth nothing once its appointment is cancelled or has started.
    const { held } = await s().getAgentStop(), seen = (id: string) => ({ heldAt: held.find((h) => h.messageId === id)!.heldAt });
    const release = (id: string) => s().releaseHeldSend(id, seen(id), randomUUID());
    await s(staff).cancelBooking(off.bookingId, {}, randomUUID()); await expectErr(release(gone!), "Conflict", { reason: "booking_over" });
    await withClk(b.startsAt.getTime(), () => expectErr(release(msg!), "Conflict", { reason: "booking_over" }));
    await release(msg!); await wRun();
    expect(await deliv(b.bookingId)).toMatchObject({ status: "sent" });
    expect(provider.calls.slice(sent).filter((c) => c.text.includes("see you"))).toHaveLength(1); // The other call is the notice of the cancellation.
    await s(staff).discardHeldSend(gone!, seen(gone!), randomUUID()); await wRun();
    expect(await deliv(off.bookingId)).toMatchObject({ status: "blocked", final_reason: "agents_stopped" });
  });

  it("queues a reminder wholly before a stop or not at all, in the middle of a run too (G-28)", async () => {
    const b = await booked(); await ready(REM);
    // The stop commits while the run asks to start: no run row is written until it is decided.
    const runs = () => env.rows("SELECT id FROM agent_runs WHERE tenant_id=$1", [env.a]), before = (await runs()).length;
    const gate = await holdLock(env.service, "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-tenant-stop:' || $1::uuid::text, 0))", [env.a]);
    const first = s().stopAgents({}, randomUUID()); await waitForLock(env.database.pool, gate.pid);
    const asked = runNow(REM); await waitForLock(env.database.pool, gate.pid, 2); expect(await runs()).toHaveLength(before); gate.release();
    await expect(asked).resolves.toMatchObject({ status: "stopped", stopReason: "tenant_killed" });
    await s().resumeAgents({ expectedRevision: (await first).result.revision }, randomUUID());
    // The stop commits before the queue step reads it.
    const flag = await holdLock(env.service, "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent-global-switch', 0))", []);
    const late = runNow(REM); await waitForLock(env.database.pool, flag.pid);
    const { revision } = (await s().stopAgents({}, randomUUID())).result; flag.release();
    await expect(late).resolves.toMatchObject({ status: "stopped", stopReason: "tenant_killed" }); expect(await sendEv(b.bookingId)).toHaveLength(0);
    await s().resumeAgents({ expectedRevision: revision }, randomUUID());
    // The queue step has read it and goes on: the stop waits, then holds what was queued.
    const link = await holdLock(env.service, "SELECT 1 FROM booking_contacts WHERE tenant_id=$1 AND booking_id=$2 FOR UPDATE", [env.a, b.bookingId]);
    const early = runNow(REM); await waitForLock(env.database.pool, link.pid);
    let done = false; const stopping = s().stopAgents({}, randomUUID()).then((r) => { done = true; return r.result; });
    await new Promise((r) => setTimeout(r, 300)); expect(done).toBe(false); link.release(); await early;
    expect(await sendEv(b.bookingId)).toHaveLength(1); const { heldSends, revision: again } = await stopping, sent = provider.calls.length;
    expect(heldSends).toBe(1); await wRun(); expect(provider.calls).toHaveLength(sent);
    await s().resumeAgents({ expectedRevision: again }, randomUUID());
    for (const h of (await s().getAgentStop()).held) await s().discardHeldSend(h.messageId, { heldAt: h.heldAt }, randomUUID());
  });

  it("handles revisions, immutability, standing approval and reminder queue", async () => {
    const f = await write(REM), second = await write(REM, { body: "See {customer_first_name}." });
    expect(f.revisions[0]).toMatchObject({ revision: f.currentRevision, current: true, channel: "email", approved: false,
      standing: null, variables: ["booking_link", "booking_start_local", "business_name", "customer_first_name"],
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect([second.currentRevision, second.revisions.slice(0, 2).map((r) => r.current)]).toEqual([f.currentRevision + 1, [true, false]]);
    const rs = await tpl().getTemplate(REV);
    await expectErr(tpl().createRevision(REV, { expectedRevision: rs.currentRevision, channel: "email",
      subject: "Hi", body: "Book: {booking_link}", timingHours: 24 }, randomUUID()), "ValidationFailed");
    await write(REV);
    await expectErr(tpl().createRevision(REV, { expectedRevision: rs.currentRevision, channel: "email",
      subject: "Hi", body: REV_BODY, timingHours: 24 }, randomUUID()), "Conflict", { reason: "stale_revision" });
    await expect(tpl(staff).createRevision(REM, { expectedRevision: second.currentRevision, channel: "email",
      subject: "Hi", body: "Hi {customer_first_name}", timingHours: 24 }, randomUUID())).rejects.toBeInstanceOf(ActionError);
    await expect(tpl(staff).getTemplate(REM)).rejects.toBeInstanceOf(ActionError);
    for (const sql of ["UPDATE message_template_revisions SET body='x' WHERE tenant_id=$1",
      "UPDATE message_template_revisions SET content_digest=repeat('a',64) WHERE tenant_id=$1",
      "DELETE FROM message_template_revisions WHERE tenant_id=$1", "DELETE FROM message_templates WHERE tenant_id=$1"])
      await expect(env.database.db.tenant(env.a, (tx) => tx.query(sql, [env.a]))).rejects.toThrow(/permission denied/);
    expect([(await tpl(ownerB, env.b).getTemplate(REM)).currentRevision,
      (await tpl(ownerB, env.b).createRevision(REM, { expectedRevision: 0, channel: "email",
        subject: "Hi", body: "Hi {customer_first_name}", timingHours: 24 }, randomUUID())).currentRevision]).toEqual([0, 1]);

    await write(REM);
    const pre = (await tpl().getTemplate(REM)).revisions[0]!;
    await expect(tpl(staff).approveTemplate(REM, { revision: pre.revision, contentDigest: pre.contentDigest }, randomUUID()))
      .rejects.toBeInstanceOf(ActionError);
    await expectErr(tpl().approveTemplate(REM, { revision: pre.revision, contentDigest: "0".repeat(64) }, randomUUID()),
      "Conflict", { reason: "template_changed" });
    const ap0 = await approve(REM), stNow = await tpl().getTemplate(REM), old = stNow.revisions[0]!;
    expect(old).toMatchObject({ approved: true, standing: { approvalId: ap0.approval.result.id, standing: "approved", sends: 0 } });
    const reqG = (d: string) => s().requestApproval({ action: { actionType: "template.standing.grant",
      target: { type: "message_template_revision", id: old.id },
      payload: { templateId: stNow.templateId, revision: old.revision, contentDigest: d } }, summary: "Grant" }, randomUUID());
    const waiting = await reqG(old.contentDigest), bad = await reqG("1".repeat(64));
    await expectErr(s().approveApproval(bad.result.id, {}, randomUUID()), "Conflict", { reason: "template_changed" });
    await write(REM, { body: "New {customer_first_name}." });
    for (const id of [ap0.approval.result.id, waiting.result.id])
      expect(await s().getApproval(id)).toMatchObject({ status: "revoked", revokeNote: "superseded", revokedBy: owner });
    await expectErr(tpl().approveTemplate(REM, { revision: old.revision, contentDigest: old.contentDigest }, randomUUID()),
      "Conflict", { reason: "template_superseded" });
    await expect(s().approveApproval(waiting.result.id, {}, randomUUID())).rejects.toBeInstanceOf(ActionError);

    const b0 = await booked();
    await write(REM);
    await enable(REM);
    expect((await runNow(REM)).decisions).toEqual([
      expect.objectContaining({ subjectId: b0.bookingId, outcome: "skipped", reason: "template_not_approved", messageId: null })]);
    const ap = await ready(REM), run = await runNow(REM), dec = run.decisions.find((d) => d.subjectId === b0.bookingId)!;
    const [ev] = await sendEv(b0.bookingId);
    expect([dec.outcome, ev!.payload.purpose]).toEqual(["queued", "transactional"]);
    expect(ev!.payload.body).toContain(LINK);
    expect(ev!.payload.body).toMatch(/^Hi Ana, see you \w{3}, \w{3} \d{1,2} at 10:00 AM at /);
    const act = await env.one<{ actor_id: string; payload: { values: Record<string, string>; standingApprovalId: string } }>(
      "SELECT actor_id, payload FROM actions WHERE tenant_id=$1 AND action_type='agent.reminder.queue' AND payload->>'bookingId'=$2",
      [env.a, b0.bookingId]);
    expect([act.actor_id, act.payload.standingApprovalId, Object.keys(act.payload.values).sort(),
      (await tpl().getTemplate(REM)).revisions[0]!.standing!.sends])
      .toEqual([agentActorId(env.a, REM), ap.approval.result.id,
        ["booking_link", "booking_start_local", "business_name", "customer_first_name"], 1]);
    await expect(env.service((tx) => tx.query("INSERT INTO agent_decisions (tenant_id,id,run_id,agent_kind,subject_type,subject_id,"
      + "contact_id,outcome,message_id,created_at) VALUES ($1,$2,$3,'appointment_reminder','booking',$4,$5,'queued',$6,$7)",
    [env.a, randomUUID(), run.id, b0.bookingId, b0.contactId, randomUUID(), new Date(env.getNow())])))
      .rejects.toThrow(/agent_decisions_one_message/);
    await wRun();
    expect([await deliv(b0.bookingId), (await runNow(REM)).decisions.filter((d) => d.subjectId === b0.bookingId).length])
      .toEqual([expect.objectContaining({ status: "sent", final_reason: null }), 0]);

  });

  it("enforces reminder window, consent, quiet hours, cap, kill, expiry and tenant isolation", async () => {
    const wc = await booked({ hour: 10 });
    await s(staff).createBooking({ resourceId, startsAt: new Date(wc.base + 11 * HOUR_MS).toISOString() }, randomUUID());
    await s(staff).createBooking({ resourceId, startsAt: new Date(wc.base + 3 * DAY_MS + 11 * HOUR_MS).toISOString() }, randomUUID());
    await ready(REM);
    expect((await runNow(REM)).decisions.map((d) => d.subjectId)).toEqual([wc.bookingId]);

    const noA = await booked({ hour: 10, email: null }), den = await booked({ hour: 11, base: noA.base, consent: "denied" });
    env.setNow(noA.base + 8 * HOUR_MS);
    await ready(REM);
    const rs2 = await runNow(REM);
    expect([rs2.decisions.find((d) => d.subjectId === noA.bookingId)?.reason,
      rs2.decisions.find((d) => d.subjectId === den.bookingId)?.reason, (await sendEv(noA.bookingId, den.bookingId)).length])
      .toEqual(["no_address", "consent_denied", 0]);
    expect((await bRun(REM, {}, { quiet: [7 * 60, 9 * 60] })).run).toMatchObject({ status: "stopped", stopReason: "quiet_hours" });
    const c1 = await booked({ hour: 10 }), c2 = await booked({ hour: 11, base: c1.base });
    env.setNow(c1.base + 8 * HOUR_MS);
    await ready(REM, { config: { maxSendsPerDay: 1 } });
    expect([(await runNow(REM)).stopReason, (await sendEv(c1.bookingId)).length, (await sendEv(c2.bookingId)).length])
      .toEqual(["daily_cap", 1, 0]);
    const k = await booked();
    await ready(REM);
    await s().killAgentKind(REM, {}, randomUUID());
    expect((await runNow(REM)).stopReason).toBe("tenant_killed");
    await s().resumeAgentKind(REM, {}, randomUUID());
    expect([(await runNow(REM)).decisions.filter((d) => d.outcome === "queued").length,
      (await sendEv(k.bookingId)).length]).toEqual([1, 1]);
    const ex = await booked({ hour: 15 });
    await ready(REM, {}, {}, 60);
    env.advance(2 * HOUR_MS);
    expect((await runNow(REM)).decisions.find((d) => d.subjectId === ex.bookingId))
      .toMatchObject({ outcome: "skipped", reason: "template_not_approved" });
    const lead = await booked({ hour: 10 });
    env.setNow(lead.base - 2 * DAY_MS);
    await ready(REM, {}, { timingHours: 72 });
    expect((await runNow(REM)).decisions.find((d) => d.subjectId === lead.bookingId)?.outcome).toBe("queued");
    const runB = await createTemplatedAgents(env.deps(), { maxCandidatesPerRun: 20, bookingLink: async () => LINK })
      .runForMember({ tenantId: env.b, actorId: ownerB }, REM, {}, randomUUID());
    expect([runB.decisions, await env.count("SELECT 1 FROM agent_decisions WHERE tenant_id=$1 AND subject_id=$2",
      [env.b, lead.bookingId])]).toEqual([[], 0]);
  });

  it.each([
    ["new revision", "approval_revoked", async () => { await write("appointment_reminder", { body: "Other {customer_first_name}." }); }],
    ["owner revoke", "approval_revoked", async (_b: string, _c: string, ap: string) => { await s().revokeApproval(ap, {}, randomUUID()); }],
    ["tampered body", "approval_missing", async (b: string) => { await tamper(b, "body", "Unapproved."); }],
    ["email changed", "destination_changed", async (_b: string, c: string) => {
      await env.setAddr(env.a, c, "normalized_email", `m-${randomUUID().slice(0, 8)}@haldenrowe.example`);
      await env.setAddr(env.a, c, "e164_phone", "+15555550144");
    }],
    ["forged destination", "approval_missing", async (b: string, c: string) => {
      const o = `o-${randomUUID().slice(0, 8)}@haldenrowe.example`;
      await env.setAddr(env.a, c, "normalized_email", o);
      await tamper(b, "destination", o);
    }],
  ])("blocks reminder delivery on %s -> %s", async (_l, reason, mutate) => {
    const { b, ap } = await bRun("appointment_reminder");
    await mutate(b.bookingId, b.contactId, ap.approval.result.id);
    await wRun();
    expect(await deliv(b.bookingId)).toMatchObject({ status: "blocked", final_reason: reason });
  });

  it("handles SMS phone change, legacy unbound send and review consent", async () => {
    const sms = await booked({ email: null });
    await env.service((tx) => tx.query("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at) "
      + "VALUES ($1,$2,'sms'::crm_consent_channel,'granted','test',$3)", [env.a, sms.contactId, new Date(env.getNow())]));
    await ready(REM, {}, { channel: "sms" });
    await runNow(REM);
    await env.setAddr(env.a, sms.contactId, "e164_phone", "+15555550145");
    const bef = provider.calls.length;
    await wRun();
    expect([provider.calls.length, await deliv(sms.bookingId)])
      .toEqual([bef, expect.objectContaining({ status: "blocked", final_reason: "destination_changed" })]);
    const { b: leg } = await bRun("appointment_reminder");
    await env.service(async (tx) => {
      await tx.query(`UPDATE actions SET payload=payload - 'destination' WHERE tenant_id=$1 AND id IN (SELECT action_id FROM outbox `
        + `WHERE ${SUBJ_SC})`, [env.a, leg.bookingId]);
      await tx.query(`UPDATE outbox SET payload=payload - 'destination' WHERE ${SUBJ_SC}`, [env.a, leg.bookingId]);
    });
    await wRun();
    expect(await deliv(leg.bookingId)).toMatchObject({ status: "sent" });

    const ok = await ended({ hour: 10, consent: "granted", outcome: "completed" });
    const none = await booked({ hour: 11, base: ok.base, outcome: "completed" });
    const den = await booked({ hour: 12, base: ok.base, consent: "denied", outcome: "completed" });
    const voi = await booked({ hour: 13, base: ok.base, consent: "granted", consentSource: "twilio-voice:CA123", outcome: "completed" });
    env.setNow(voi.endsAt.getTime() + 26 * HOUR_MS);
    const ap = await ready("review_request"), rRev = await runNow("review_request");
    expect([rRev.decisions.find((d) => d.subjectId === ok.bookingId)?.approvalId,
      ...[none, den, voi].map((x) => rRev.decisions.find((d) => d.subjectId === x.bookingId)?.reason)])
      .toEqual([ap.approval.result.id, "consent_missing", "consent_denied", "consent_missing"]);
    await wRun();
    expect(await deliv(ok.bookingId)).toMatchObject({ status: "sent", final_reason: null });
    expect(provider.delivered.find((d) => d.request.text.split(/\s+/).some((tok) => tok === REV_URL))!.request.headers["List-Unsubscribe-Post"])
      .toBe("List-Unsubscribe=One-Click");
    const web = await ended({ consent: "granted", consentSource: "booking_page", outcome: "completed" });
    await ready("review_request");
    expect((await runNow("review_request")).decisions.find((d) => d.subjectId === web.bookingId)?.outcome).toBe("queued");
    await env.service((tx) => tx.query("UPDATE crm_contact_consent SET source='twilio-voice:CA999' WHERE tenant_id=$1 AND contact_id=$2",
      [env.a, web.contactId]));
    await wRun();
    expect(await deliv(web.bookingId)).toMatchObject({ status: "blocked", final_reason: "consent_missing" });

  });

  it("enforces review contact cap, window, outcome checks and row lock", async () => {
    const f1 = await booked({ hour: 10, consent: "granted", outcome: "completed" });
    const f2 = await booked({ hour: 12, base: f1.base, contactId: f1.contactId, outcome: "completed" });
    const capR = await revAt(f2);
    expect([capR.decisions.filter((d) => d.outcome === "queued").length,
      capR.decisions.some((d) => d.outcome === "skipped" && d.reason === "contact_cap")]).toEqual([1, true]);
    const rec = await booked({ hour: 10, consent: "granted", outcome: "completed" });
    env.setNow(rec.endsAt.getTime() + 2 * HOUR_MS);
    await ready(REV);
    expect((await runNow(REV)).decisions).toHaveLength(0);
    env.setNow(rec.endsAt.getTime() + 9 * DAY_MS);
    expect((await runNow(REV)).decisions).toHaveLength(0);
    const comp = await booked({ hour: 9, consent: "granted", outcome: "completed" });
    const ns = await booked({ hour: 10, base: comp.base, consent: "granted", outcome: "no_show" });
    const un = await booked({ hour: 11, base: comp.base, consent: "granted" });
    const ca = await booked({ hour: 12, base: comp.base, consent: "granted", outcome: "completed" });
    await cancelAt(ca.bookingId, ca.startsAt);
    expect((await revAt(ca)).decisions.map((d) => [d.subjectId, d.outcome])).toEqual([[comp.bookingId, "queued"]]);
    const fact = (id: string, k: TemplatedKind) => env.service((tx) => loadBookingFact(tx, env.a, id, k));
    expect([await fact(comp.bookingId, REV) !== null, await fact(ca.bookingId, REM)]).toEqual([true, null]);
    for (const o of [ns, un, ca]) expect(await fact(o.bookingId, REV)).toBeNull();
    for (const o of [comp, ns, un]) expect(await fact(o.bookingId, REM)).not.toBeNull();
    const up = await booked({ hour: 10, consent: "granted" });
    env.setNow(up.startsAt.getTime() - 2 * HOUR_MS);
    await ready(REM);
    expect((await runNow(REM)).decisions.find((d) => d.subjectId === up.bookingId)?.outcome).toBe("queued");
    const b1 = await booked({ hour: 9, consent: "granted", outcome: "completed" }), bs = [b1];
    for (const h of [10, 11, 12]) bs.push(await booked({ hour: h, base: b1.base, consent: "granted", outcome: "completed" }));
    const [, b2, b3, b4] = bs as [typeof b1, typeof b1, typeof b1, typeof b1];
    env.setNow(b4.endsAt.getTime() + 26 * HOUR_MS);
    await ready(REV);
    await mark(b1.bookingId, b1.startsAt, "no_show");
    expect((await runNow(REV)).decisions.map((d) => d.subjectId).sort()).toEqual([b2, b3, b4].map((x) => x.bookingId).sort());
    await mark(b2.bookingId, b2.startsAt, "no_show");
    await env.service((tx) => tx.query("UPDATE bookings SET outcome=NULL, outcome_set_at=NULL, outcome_set_by=NULL "
      + "WHERE tenant_id=$1 AND id=$2", [env.a, b3.bookingId]));
    await cancelAt(b4.bookingId, b4.startsAt);
    await wRun();
    for (const x of [b2, b3, b4])
      expect(await deliv(x.bookingId)).toMatchObject({ status: "blocked", final_reason: "booking_not_completed" });
    const old = await booked({ hour: 9, consent: "granted" });
    env.setNow(old.endsAt.getTime() + 3 * DAY_MS);
    await ready(REV);
    expect((await runNow(REV)).decisions).toHaveLength(0);
    await mark(old.bookingId, old.startsAt, "completed");
    expect((await runNow(REV)).decisions.find((d) => d.subjectId === old.bookingId)?.outcome).toBe("queued");
    const fast = await booked({ hour: 9, consent: "granted", outcome: "completed" }), t0 = Date.now();
    expect((await revAt(fast)).decisions.filter((d) => d.outcome === "queued")).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(5_000);
    for (const [sql, params] of [["UPDATE bookings SET outcome='no_show' WHERE tenant_id=$1 AND id=$2", []],
      ["UPDATE bookings SET status='cancelled', cancelled_at=now(), cancelled_by=$3, outcome=NULL, "
        + "outcome_set_at=NULL, outcome_set_by=NULL WHERE tenant_id=$1 AND id=$2", [staff]]] as const) {
      const lb = await booked({ hour: 9, consent: "granted", outcome: "completed" });
      env.setNow(lb.endsAt.getTime() + 26 * HOUR_MS);
      await ready("review_request");
      const { waited, result } = await queueDuring(lb.bookingId, sql, [...params]);
      expect([waited, result.decisions.filter((d) => d.outcome === "queued").length, (await sendEv(lb.bookingId)).length])
        .toEqual([true, 0, 0]);
    }

  });

  it("handles agent settings, booking links, scheduling and suggestions", async () => {
    const cfg = (rev: number, config: Record<string, unknown>, enabled = true) => ({
      enabled, quietStartMinute: 0, quietEndMinute: 0, timeZone: "UTC", maxCostMicrosPerDay: 1_000_000, config, expectedRevision: rev });
    const di = await s().getAgentKindStatus("document_intake");
    await expectErr(s().updateAgentKindSettings("document_intake", cfg(di.revision, {}), randomUUID()),
      "Conflict", { reason: "kind_not_available" });
    expect((await s().updateAgentKindSettings("document_intake", cfg(di.revision, {}, false), randomUUID())).result.settings.enabled)
      .toBe(false);
    const rr = await s().getAgentKindStatus(REV);
    for (const bad of [{}, { reviewUrl: "http://reviews.example.test/x" }])
      await expectErr(s().updateAgentKindSettings(REV, cfg(rr.revision, bad), randomUUID()), "ValidationFailed");
    expect((await s().updateAgentKindSettings(REV, cfg(rr.revision, { reviewUrl: REV_URL }), randomUUID())).result.settings)
      .toMatchObject({ enabled: true, config: { reviewUrl: REV_URL } });
    const sg = "s".repeat(32), mkL = (sec: string, url: string) => () => createBookingLinkProvider({ secret: sec, publicBaseUrl: url });
    for (const [sec, url, re] of [["short", "https://book.example.test", /at least 32/],
      [sg, "javascript:alert(1)", /http or https/], [sg, "not a url", /not a URL/]] as const) expect(mkL(sec, url)).toThrow(re);
    expect(mkL(sg, "https://book.example.test")()).toBeTypeOf("function");
    const base = controlsFromRow(undefined, REM);
    expect([templatedSettings({ ...base, config: {} } as never, REM).maxSendsPerDay,
      templatedSettings({ ...base, config: {} } as never, REV).maxSendsPerDay,
      templatedSettings({ ...base, config: { maxSendsPerDay: 7 } } as never, REM).maxSendsPerDay]).toEqual([200, 20, 7]);
    await write(REV);
    const apExp = await approve(REV), apR = await env.one<{ requested_at: Date; expires_at: Date }>(
      "SELECT requested_at, expires_at FROM approvals WHERE tenant_id=$1 AND id=$2", [env.a, apExp.approval.result.id]);
    expect(apR.expires_at.getTime() - apR.requested_at.getTime()).toBe(30 * DAY_MS);
    await booked();
    await ready(REM);
    const bare = createTemplatedAgents(env.deps(), { maxCandidatesPerRun: 5 });
    await expectErr(bare.runForMember({ tenantId: env.a, actorId: owner }, REM, {}, randomUUID()),
      "Conflict", { reason: "booking_link_unconfigured" });
    await write(REM, { body: "Hi {customer_first_name}, see you {booking_start_local} at {business_name}." });
    await approve(REM);
    expect((await bare.runForMember({ tenantId: env.a, actorId: owner }, REM, {}, randomUUID())).status).not.toBe("running");
    await ready(REM);
    await ready(REV);
    const sk = randomUUID(), r1 = await agents().runForMember({ tenantId: env.a, actorId: owner }, REM, {}, sk);
    const r2 = await agents().runForMember({ tenantId: env.a, actorId: owner }, REV, {}, sk);
    expect([r2.id !== r1.id, r2.agent]).toEqual([true, REV]);
    for (const r of [r1, r2])
      expect((await env.rows<{ idempotency_key: string }>("SELECT idempotency_key FROM actions WHERE tenant_id=$1 AND target->>'id'=$2",
        [env.a, r.id])).map((x) => x.idempotency_key))
        .toEqual(expect.arrayContaining([`agent:${r.agent}:start:${r.id}`, `agent:${r.agent}:finish:${r.id}`]));
    const sch = await booked();
    await ready(REM);
    const sl = new Date(env.getNow()).toISOString();
    expect((await env.service((tx) => dueKindTenants(tx, REM, new Date(env.getNow()), sl))).tenantIds).toContain(env.a);
    const sc1 = await agents().runScheduled(REM, env.a, sl);
    expect([sc1.decisions.find((d) => d.subjectId === sch.bookingId)?.outcome, (await agents().runScheduled(REM, env.a, sl)).id])
      .toEqual(["queued", sc1.id]);
    expect((await env.service((tx) => dueKindTenants(tx, REM, new Date(env.getNow()), sl))).tenantIds).not.toContain(env.a);
    const { name } = await env.one<{ name: string }>("SELECT name FROM tenants WHERE tenant_id=$1", [env.a]);
    const cp = async () => companyFactsForPrompt(await env.database.db.tenant(env.a, (tx) => readCompanyFacts(tx, env.a)));
    const sug = (k: TemplatedKind, key = randomUUID(), actor = owner, t = env.a, on = true) =>
      agents(on).suggest({ tenantId: t, actorId: actor }, k, { channel: "email" }, key);
    await enable(REM, { cost: 1_000_000 });
    modelCalls.length = 0;
    const mk = randomUUID();
    expect(await sug(REM, mk)).toMatchObject({ agentKind: REM, channel: "email", costWarning: false });
    expect(modelCalls).toEqual([{ company: expect.objectContaining({ name, tone: NOT_KNOWN }), kind: REM,
      channel: "email", variables: ["booking_link", "booking_start_local", "business_name", "customer_first_name"] }]);
    expect(await env.rows("SELECT call_key, run_id, lane, outcome, cost_micros::text, model FROM agent_model_calls "
      + "WHERE tenant_id=$1 AND call_key LIKE $2", [env.a, `agent:${REM}:suggestion:%${mk}%`])).toEqual([{
      call_key: `agent:${REM}:suggestion:member:${owner}:${mk}:0`, run_id: null, lane: "no_personal_data",
      outcome: "ok", cost_micros: String(Math.ceil((120 * 350_000 + 60 * 750_000) / 1_000_000)), model: FAKE_MODEL_ID }]);
    await expectErr(sug(REM, mk), "Conflict", { reason: "suggestion_used" });
    const worst = worstCase(FAKE_MODEL_PRICES, createFakeTextModel("no_personal_data"), suggestionRequest(await cp(), REV, "email")).costMicros;
    await enable(REV, { cost: worst + 5 });
    modelCalls.length = 0;
    await sug(REV);
    expect((await env.rows<{ actor_id: string }>("SELECT actor_id FROM actions WHERE tenant_id=$1 AND action_type='agent.cost.warn' "
      + "AND payload->>'agentKind'=$2 AND created_at >= $3", [env.a, REV, new Date(env.getNow() - HOUR_MS)])).map((r) => r.actor_id))
      .toEqual([agentActorId(env.a, REV)]);
    await expectErr(sug(REV), "Conflict", { reason: "cost_cap" });
    expect(modelCalls).toHaveLength(1);
    await env.service((tx) => tx.query("DELETE FROM agent_settings WHERE tenant_id=$1 AND agent_kind=$2", [env.b, REV]));
    await sug(REV, randomUUID(), ownerB, env.b);
    expect(await env.one("SELECT enabled FROM agent_settings WHERE tenant_id=$1 AND agent_kind=$2", [env.b, REV]))
      .toEqual({ enabled: false });
    await expectErr(sug(REM, randomUUID(), owner, env.a, false), "NotFound");
    await expect(sug(REM, randomUUID(), staff)).rejects.toBeInstanceOf(ActionError);
    await expectErr(sug("inquiry_followup" as TemplatedKind), "NotFound");
    expect(() => createTemplatedAgents(env.deps(), { maxCandidatesPerRun: 5,
      suggestion: { model: createFakeTextModel("personal_data") as never } })).toThrow(/no_personal_data/);
    await enable(REM);
    await expectErr(createTemplatedAgents(env.deps(), { maxCandidatesPerRun: 5,
      suggestion: { model: createFakeTextModel("no_personal_data", () => ({ subject: "Hi", body: "Review: {review_link}" })) } })
      .suggest({ tenantId: env.a, actorId: owner }, REM, { channel: "email" }, randomUUID()), "Conflict", { reason: "model_invalid" });
  });
});
