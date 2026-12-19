// M6 inquiry follow-up agent (G-1..G-12) under the runtime role with injected clock and fake models.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOT_KNOWN, TenantDenied, type ActionCommand, type FollowUpPrompt } from "@zs/contracts";
import { DatabaseUnavailable } from "@zs/db";
import {
  agentActorId, agentAuthorize, createFakeFollowUpModel as fm, createFakeProvider, createSession,
  creditWallet, directDispatch, followUpRunId, inQuietHours, memberAuthorize, runFollowUps, setGlobalAgentSwitch,
} from "../src/index.js";
import {
  BASE_FU, DAY, HOUR, expectAll, expectErr, mkCmd, mkDeliveryWorker, openFollowUpWorld, rejection, waitForLock,
} from "./edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
const o = () => w.session(w.owner), st = () => w.session(w.staff);
const sch = (m = fm(), max = 50) => w.agent(m, max).runScheduled(w.a, randomUUID());
const decs = (id: string) => w.rows<{ intake_item_id: string; outcome: string; reason: string | null; reply_id: string | null }>(
  "SELECT intake_item_id,outcome,reason,reply_id FROM agent_followups WHERE tenant_id=$1 AND run_id=$2 ORDER BY created_at,id", [w.a, id]);
const sendEv = (id: string) => w.rows(
  "SELECT 1 FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested' AND payload->>'messageId'=$2", [w.a, id]);
const draftsSince = (t: number) => w.count(
  "SELECT count(*) AS n FROM agent_followups WHERE tenant_id=$1 AND outcome='drafted' AND created_at>=$2", [w.a, new Date(t)]);
const asAg = (t = w.a) => directDispatch(w.deps(), t, agentActorId(t), agentAuthorize);
const suppress = (emails: string[]) => w.service(async (tx) => {
  for (const e of emails) {
    await tx.query("INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at)"
      + " VALUES ($1,'email',$2,'unsubscribe','test',$3)", [w.a, e, w.clk.clock.now()]);
  }
});
const replyRows = (q: string, p: unknown[]) => w.rows(q, p);
const runObj = (status: string, stopReason: string | null, extra = {}) => ({ status, stopReason, ...extra });

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z", true); });
afterAll(() => w?.close());
beforeEach(() => w.nextEpoch());

describe("inquiry follow-up agent (G-1..G-12)", () => {
  it("drafts without sending, delivers once after owner approval, enforces A-16 and boundaries", async () => {
    const { itemId, contactId, email } = await w.inquiry({ name: "Mara Quill", notes: "Can I bring my dog?" });
    w.clk.add(25 * HOUR);
    const m = fm(), run = await w.agent(m).runForMember({ tenantId: w.a, actorId: w.owner }, {}, randomUUID());
    const [d] = run.decisions, rid = d!.replyId!;
    expect(run).toMatchObject(runObj("completed", null, { considered: 1, drafted: 1, skipped: 0, requestedBy: w.owner }));
    expect(d).toMatchObject({ intakeItemId: itemId, contactId, outcome: "drafted", reason: null });
    expect(m.prompts).toEqual([{
      company: { name: "Tenant A", description: NOT_KNOWN, services: NOT_KNOWN, timeZone: NOT_KNOWN,
        hours: NOT_KNOWN, tone: NOT_KNOWN, policies: NOT_KNOWN },
      customerName: "Mara Quill", requestedAt: new Date(w.clk.now - 25 * HOUR).toISOString(),
      notes: "Can I bring my dog?", booking: { startsAt: expect.any(String), endsAt: expect.any(String), timeZone: "UTC" },
    } satisfies FollowUpPrompt]);
    expect(JSON.stringify(m.prompts)).not.toContain(email);
    expect((await replyRows("SELECT status,drafted_by,subject FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [w.a, rid]))[0])
      .toEqual({ status: "draft", drafted_by: agentActorId(w.a), subject: "Following up from Tenant A" });
    expect(await o().getApproval(d!.approvalId!)).toMatchObject({ actionType: "inbox.reply.send",
      target: { type: "inbox_reply", id: rid }, payload: { replyId: rid, destination: email },
      status: "pending", requestedBy: agentActorId(w.a) });
    expect([(await o().getThread(`c_${contactId}`)).drafts, (await sendEv(rid)).length]).toEqual([1, 0]);
    expect(await w.count("SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='message.send_requested'"
      + " AND processed_at IS NULL", [w.a])).toBe(0);
    const prov = createFakeProvider({ clock: w.clk.clock }), wk = mkDeliveryWorker(w.service, prov, w.clk.clock, "m6");
    await w.service((tx) => creditWallet(tx, { tenantId: w.a, ledgerId: randomUUID(), amount: 100,
      idempotencyKey: `credit:${randomUUID()}`, now: w.clk.clock.now() }));
    expect([await wk.runOnce(), prov.calls.length]).toEqual([expect.objectContaining({ ingested: 0, claimed: 0 }), 0]);
    w.clk.add(60_000);
    expect((await o().approveReply(rid, {}, randomUUID())).result)
      .toMatchObject({ status: "approved", approvedBy: { userId: w.owner } });
    expect(await sendEv(rid)).toHaveLength(1);
    w.clk.add(60_000);
    expect(await wk.runOnce()).toMatchObject({ ingested: 1, claimed: 1, results: [{ outcome: "sent" }] });
    expect(prov.delivered[0]!.request).toMatchObject({ to: email, subject: "Following up from Tenant A" });
    w.clk.add(60_000);
    expect([await wk.runOnce(), prov.calls.length]).toEqual([expect.objectContaining({ ingested: 0, claimed: 0 }), 1]);

    await w.nextEpoch();
    const { contactId: c2, email: e2 } = await w.inquiry("Ione Drew"); w.clk.add(25 * HOUR);
    const d2 = (await sch()).decisions.find((i) => i.contactId === c2)!;
    expect((await o().getApproval(d2.approvalId!)).send).toMatchObject({ channel: "email", destination: e2 });
    w.clk.add(60_000); await o().approveReply(d2.replyId!, {}, randomUUID());
    await w.service((tx) => tx.query("UPDATE crm_contacts SET normalized_email=$3,e164_phone=$4 WHERE tenant_id=$1 AND id=$2",
      [w.a, c2, "ione.new@example.com", "+15555550143"]));
    const p2 = createFakeProvider({ clock: w.clk.clock }); w.clk.add(60_000);
    await mkDeliveryWorker(w.service, p2, w.clk.clock, "m6-bound").runOnce();
    expect(p2.calls).toHaveLength(0);
    expect(await replyRows("SELECT status,final_reason,bound_address FROM message_deliveries WHERE tenant_id=$1 AND message_id=$2",
      [w.a, d2.replyId])).toEqual([{ status: "blocked", final_reason: "destination_changed", bound_address: e2 }]);
    expect(await replyRows("SELECT status FROM inbox_replies WHERE tenant_id=$1 AND id=$2", [w.a, d2.replyId]))
      .toEqual([{ status: "failed" }]);

    await w.dueInquiries(1);
    const { replyId: r3, approvalId: a3 } = (await sch()).decisions[0]!;
    await expectAll([
      () => st().approveReply(r3!, {}, randomUUID()), () => st().approveApproval(a3!, {}, randomUUID()),
      () => asAg()(mkCmd(w.a, "approval.approve", "approval", a3!, { approvalId: a3! })),
      () => asAg()(mkCmd(w.a, "inbox.reply.send", "inbox_reply", r3!, { replyId: r3! })),
      () => directDispatch(w.deps(), w.a, w.owner, memberAuthorize(w.a, w.owner))(
        mkCmd(w.a, "agent.run.start", "agent_run", randomUUID(), { runId: randomUUID(), requestedBy: w.owner, maxDecisions: 3 })),
      () => w.agent(fm()).runForMember({ tenantId: w.a, actorId: w.staff }, {}, randomUUID()),
    ], TenantDenied);
    expect([(await o().getApproval(a3!)).status, (await sendEv(r3!)).length]).toEqual(["pending", 0]);
    await o().discardReply(r3!, {}, randomUUID());
    expect((await o().getApproval(a3!)).status).toBe("revoked");
    w.clk.add(HOUR); expect(await sch()).toMatchObject({ considered: 0, drafted: 0 });
  });

  it("skips ineligible, superseded, bad-output inquiries and prioritizes undecided ones (G-7, G-8)", async () => {
    const sup = await w.inquiry("Suppressed Sam"), den = await w.inquiry("Denied Dee");
    const noEm = await w.inquiry({ name: "Phone Only Pat", phone: "+15555550123" }), fine = await w.inquiry("Fine Fay");
    const inv = await w.inquiry({ name: "Reserved Rory", email: `rory-${randomUUID().slice(0, 8)}@example.invalid` });
    await suppress([sup.email]);
    await w.service(async (tx) => {
      await tx.query("INSERT INTO crm_contact_consent (tenant_id,contact_id,channel,status,source,recorded_at)"
        + " VALUES ($1,$2,'email','denied','test',$3) ON CONFLICT (tenant_id,contact_id,channel) DO UPDATE SET status='denied'",
      [w.a, den.contactId, w.clk.clock.now()]);
      await tx.query("UPDATE crm_contacts SET normalized_email=NULL WHERE tenant_id=$1 AND id=$2", [w.a, noEm.contactId]);
    });
    w.clk.add(25 * HOUR);
    const m1 = fm(), r1 = await sch(m1), byIt = new Map((await decs(r1.id)).map((r) => [r.intake_item_id, r]));
    expect(r1).toMatchObject({ status: "completed", considered: 5, drafted: 1, skipped: 4 });
    expect(byIt.get(sup.itemId)).toMatchObject({ outcome: "skipped", reason: "suppressed", reply_id: null });
    expect(byIt.get(den.itemId)).toMatchObject({ outcome: "skipped", reason: "consent_denied" });
    expect([byIt.get(noEm.itemId)?.reason, byIt.get(inv.itemId)?.reason]).toEqual(["no_email", "no_email"]);
    expect([byIt.get(fine.itemId)?.outcome, m1.prompts.map((p) => p.customerName)]).toEqual(["drafted", ["Fine Fay"]]);

    await w.nextEpoch();
    const old = await w.inquiry("Old Ollie"); w.clk.add(15 * DAY);
    const ans = await w.inquiry("Answered Ann"), rep = await w.inquiry("Repeat Rae"); w.clk.add(HOUR);
    const latest = await w.inquiry({ name: "Repeat Rae", email: rep.email });
    expect(latest.contactId).toBe(rep.contactId);
    await st().draftReply({ contactId: ans.contactId, body: "Parking out back." }, randomUUID());
    w.clk.add(25 * HOUR); const young = await w.inquiry("Young Yan"), r2 = await sch();
    expect(r2.decisions.map((d) => d.intakeItemId)).toEqual([latest.itemId]);
    for (const s of [old, ans, rep, young]) expect(r2.decisions.some((d) => d.intakeItemId === s.itemId)).toBe(false);

    await w.nextEpoch();
    const first = await w.inquiry("Lio Marsh"); w.clk.add(25 * HOUR);
    let newer: Awaited<ReturnType<typeof w.inquiry>> | undefined;
    const sp = await sch(fm(async () => {
      w.clk.add(60_000); newer = await w.inquiry({ name: "Lio Marsh", email: first.email });
      return { subject: "Hello", body: "Checking in." };
    }));
    expect([newer!.contactId, sp.decisions]).toEqual([first.contactId,
      [expect.objectContaining({ intakeItemId: first.itemId, outcome: "skipped", reason: "superseded" })]]);
    expect(await w.count("SELECT count(*) AS n FROM inbox_replies WHERE tenant_id=$1 AND contact_id=$2", [w.a, first.contactId])).toBe(0);
    w.clk.add(25 * HOUR);
    expect((await sch()).decisions).toEqual([expect.objectContaining({ intakeItemId: newer!.itemId, outcome: "drafted" })]);

    await w.nextEpoch();
    const [br, em, ok] = await w.dueInquiries(3);
    const rm = await sch(fm((p) => {
      if (p.customerName === "Guest 0") throw new Error("model down");
      return p.customerName === "Guest 1" ? { subject: "Hi", body: "   " } : { subject: "  Hello again  ", body: "  Checking in.  " };
    })), byId = new Map(rm.decisions.map((d) => [d.intakeItemId, d]));
    expect([rm.drafted, rm.skipped, byId.get(br!.itemId)?.reason, byId.get(em!.itemId)?.reason])
      .toEqual([1, 2, "model_error", "model_invalid"]);
    const [r] = await replyRows("SELECT subject,body FROM inbox_replies WHERE tenant_id=$1 AND id=$2",
      [w.a, byId.get(ok!.itemId)!.replyId]);
    expect(r).toEqual({ subject: "Hello again", body: "Checking in." });

    await w.nextEpoch();
    const stuck = [await w.inquiry("Suppressed Sid"), await w.inquiry("Suppressed Sue")];
    await suppress(stuck.map((s) => s.email)); w.clk.add(25 * HOUR);
    expect(await sch(fm(), 2)).toMatchObject({ considered: 2, drafted: 0, skipped: 2 });
    const fresh = await w.inquiry("Fresh Fern"); w.clk.add(25 * HOUR);
    const rp = await sch(fm(), 2), skipped = rp.decisions.find((d) => d.outcome === "skipped")!.intakeItemId;
    expect(rp).toMatchObject({ considered: 2, drafted: 1, skipped: 1 });
    expect(rp.decisions.find((d) => d.outcome === "drafted")?.intakeItemId).toBe(fresh.itemId);
    expect((await sch(fm(), 1)).decisions.map((d) => d.intakeItemId)).toEqual([stuck.find((s) => s.itemId !== skipped)!.itemId]);
  });

  it("holds daily/contact/candidate caps, future clocks, mid-way retries and overlapping calls (G-4)", async () => {
    await w.configure({ maxDraftsPerDay: 3 });
    const made = await w.dueInquiries(8), since = w.clk.now;
    const runs = await Promise.all(Array.from({ length: 4 }, () => sch()));
    const dr = await w.rows<{ intake_item_id: string }>(
      "SELECT intake_item_id FROM agent_followups WHERE tenant_id=$1 AND outcome='drafted' AND created_at>=$2", [w.a, new Date(since)]);
    expect([await draftsSince(since), runs.reduce((s, r) => s + r.drafted, 0), new Set(dr.map((r) => r.intake_item_id)).size])
      .toEqual([3, 3, 3]);
    expect(dr.every((r) => made.some((m) => m.itemId === r.intake_item_id))).toBe(true);
    expect(runs.every((r) => r.status === "completed" || r.stopReason === "daily_cap")).toBe(true);
    expect(runs.some((r) => r.stopReason === "daily_cap")).toBe(true);
    expect(await o().getFollowUpStatus()).toMatchObject({ canDraft: false, blockedBy: "daily_cap" });
    w.clk.add(DAY + 1); expect((await sch()).drafted).toBe(3);

    await w.nextEpoch({ maxDraftsPerContact: 1, contactWindowHours: 72 });
    const c1 = await w.inquiry("Kai"); w.clk.add(25 * HOUR);
    await o().discardReply((await sch()).decisions[0]!.replyId!, {}, randomUUID());
    const c2 = await w.inquiry({ name: "Kai", email: c1.email }); w.clk.add(25 * HOUR);
    expect((await sch()).decisions)
      .toEqual([expect.objectContaining({ intakeItemId: c2.itemId, outcome: "skipped", reason: "contact_cap" })]);
    w.clk.add(48 * HOUR);
    expect((await sch()).decisions).toEqual([expect.objectContaining({ intakeItemId: c2.itemId, outcome: "drafted" })]);

    await w.nextEpoch({ maxDraftsPerDay: 1 }); await w.dueInquiries(2);
    expect(await sch()).toMatchObject({ drafted: 1, stopReason: "daily_cap" });
    w.clk.add(-30 * 60_000); expect(await sch()).toMatchObject({ drafted: 0, stopReason: "daily_cap" });

    const s0 = await w.nextEpoch({ maxDraftsPerContact: 1, contactWindowHours: 72 });
    const k1 = await w.inquiry("Kai"); w.clk.now = s0 + 25 * HOUR;
    await o().discardReply((await sch()).decisions[0]!.replyId!, {}, randomUUID());
    w.clk.now = s0 + 30 * 60_000; const k2 = await w.inquiry({ name: "Kai", email: k1.email });
    w.clk.now = s0 + 24 * HOUR + 31 * 60_000;
    expect((await sch()).decisions)
      .toEqual([expect.objectContaining({ intakeItemId: k2.itemId, outcome: "skipped", reason: "contact_cap" })]);
    await w.nextEpoch(); await w.dueInquiries(3);
    expect(await sch(fm(), 2)).toMatchObject({ considered: 2, drafted: 2 });

    await w.nextEpoch(); await w.dueInquiries(4);
    const real = asAg(), reports: unknown[] = [], rk1 = `schedule:${randomUUID()}`; let drafts = 0;
    const flaky = async (c: ActionCommand) => {
      if (c.actionType === "agent.followup.draft" && ++drafts === 2) throw new DatabaseUnavailable("connect");
      return real(c);
    };
    const go = (db: typeof w.database.db, dispatch: typeof real, key: string) => runFollowUps({
      db, clock: w.clk.clock, model: fm(), config: { maxCandidatesPerRun: 2 }, dispatch, report: (e) => reports.push(e.error),
    }, w.a, { key, requestedBy: null });
    await expect(go(w.database.db, flaky, rk1)).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(reports.splice(0)).toEqual([expect.any(DatabaseUnavailable)]);
    const [open] = await w.rows<{ id: string; status: string }>(
      "SELECT id,status FROM agent_runs WHERE tenant_id=$1 ORDER BY started_at DESC LIMIT 1", [w.a]);
    expect([open!.status, (await decs(open!.id)).length]).toEqual(["running", 1]);
    expect(await go(w.database.db, real, rk1)).toMatchObject({ id: open!.id, status: "completed", considered: 2, drafted: 2 });
    expect(await draftsSince(w.clk.now - 25 * HOUR)).toBe(2);

    await w.nextEpoch(); await w.dueInquiries(4);
    const rk2 = `schedule:${randomUUID()}`;
    const gate = () => { let op!: () => void; return { done: new Promise<void>((r) => { op = r; }), open: () => op() }; };
    const bR = gate(), a1 = gate(), bC = gate(), a2 = gate();
    let startB!: (p: Promise<unknown>) => void, bReads = 0, aDecs = 0;
    const second = new Promise<unknown>((r) => { startB = r; });
    const bDb: typeof w.database.db = { ...w.database.db, tenant: async (t, fn) => {
      const rd = ++bReads; if (rd === 2) await a1.done; if (rd === 4) await a2.done;
      const res = await w.database.db.tenant(t, fn); if (rd === 1) bR.open(); if (rd === 3) bC.open(); return res;
    } };
    const aDisp = async (cmd: ActionCommand) => {
      const dec = cmd.actionType === "agent.followup.draft" || cmd.actionType === "agent.followup.skip";
      if (dec && aDecs === 0) await bR.done; if (dec && aDecs === 1) await bC.done;
      if (cmd.actionType === "agent.run.finish") await second.catch(() => undefined);
      const res = await real(cmd); if (cmd.actionType === "agent.run.start") startB(go(bDb, real, rk2));
      if (dec && ++aDecs === 1) a1.open(); if (dec && aDecs === 2) a2.open(); return res;
    };
    const settled = await Promise.allSettled([go(w.database.db, aDisp, rk2), second]), rid = followUpRunId(w.a, rk2);
    expect([(await decs(rid)).length, await draftsSince(w.clk.now - 25 * HOUR), reports, settled.map((r) => r.status)])
      .toEqual([2, 2, [], ["fulfilled", "fulfilled"]]);
    expect(await o().getFollowUpRun(rid)).toMatchObject({ status: "completed", considered: 2, drafted: 2 });
  });

  const ny = { ...BASE_FU, timeZone: "America/New_York", quietStartMinute: 21 * 60, quietEndMinute: 8 * 60 };
  it.each([
    [ny, "2026-10-21T00:59:00Z", false], [ny, "2026-10-21T01:00:00Z", true], [ny, "2026-10-21T11:59:00Z", true],
    [ny, "2026-10-21T12:00:00Z", false], [ny, "2026-11-10T01:30:00Z", false], [ny, "2026-11-10T02:00:00Z", true],
    [{ ...ny, quietStartMinute: 600, quietEndMinute: 600 }, "2026-10-21T14:00:00Z", false],
    [{ ...ny, timeZone: "UTC", quietStartMinute: 9 * 60, quietEndMinute: 17 * 60 }, "2026-10-21T16:59:00Z", true],
  ])("quiet hours %j at %s -> %s", (cfg, ts, exp) => expect(inQuietHours(cfg, new Date(ts))).toBe(exp));

  it("enforces kills, quiet hours lock wait, post-lock instant, CAS settings, replay and two-tenant RLS", async () => {
    await w.dueInquiries(2);
    expect((await st().killFollowUp({ note: "Wrong tone" }, randomUUID())).result)
      .toMatchObject({ canDraft: false, blockedBy: "tenant_killed", killed: { by: w.staff, note: "Wrong tone" } });
    const m = fm(); expect(await sch(m)).toMatchObject(runObj("stopped", "tenant_killed", { considered: 0 }));
    expect(m.prompts).toHaveLength(0);
    await expect(st().resumeFollowUp({}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    await o().resumeFollowUp({}, randomUUID()); expect(await sch(m)).toMatchObject(runObj("completed", null, { drafted: 2 }));

    await w.nextEpoch(); await w.dueInquiries(2);
    const mid = fm(async () => {
      if (mid.prompts.length === 1) await st().killFollowUp({}, randomUUID()); return { subject: "H", body: "C." };
    });
    expect(await sch(mid)).toMatchObject({ status: "stopped", stopReason: "tenant_killed", drafted: 0, skipped: 1,
      decisions: [expect.objectContaining({ outcome: "skipped", reason: "tenant_killed" })] });
    expect(await w.count("SELECT count(*) AS n FROM inbox_replies WHERE tenant_id=$1 AND drafted_by=$2 AND created_at>=$3",
      [w.a, agentActorId(w.a), new Date(w.clk.now)])).toBe(0);

    await w.nextEpoch({ maxDraftsPerDay: 200 }); await w.dueInquiries(16);
    const since = w.clk.now; let rel!: () => void, started = 0; const gate = new Promise<void>((r) => { rel = r; });
    const runs = Array.from({ length: 4 }, () => sch(fm(async () => { started += 1; await gate; return { subject: "H", body: "C." }; })));
    while (started < 4) await new Promise((r) => setTimeout(r, 5)); rel();
    while ((await draftsSince(since)) < 1) await new Promise((r) => setTimeout(r, 2));
    await o().killFollowUp({}, randomUUID());
    const atKill = await draftsSince(since), done = await Promise.all(runs);
    expect(atKill).toBeGreaterThanOrEqual(1); expect(await draftsSince(since)).toBe(atKill);
    expect(done.every((r) => r.status === "completed" || r.stopReason === "tenant_killed")).toBe(true);

    await w.nextEpoch(); await w.dueInquiries(1);
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: true, note: "Incident", now: w.clk.clock.now() }));
    expect(await o().getFollowUpStatus()).toMatchObject({ globalKilled: true, canDraft: false, blockedBy: "global_killed" });
    expect(await sch()).toMatchObject(runObj("stopped", "global_killed"));
    await w.service((tx) => setGlobalAgentSwitch(tx, { killed: false, now: w.clk.clock.now() }));
    expect(await sch()).toMatchObject(runObj("completed", null, { drafted: 1 }));
    await w.configure({ enabled: false }); await w.dueInquiries(1);
    expect(await sch()).toMatchObject(runObj("stopped", "disabled"));
    expect(await w.session(w.ownerB, w.b).getFollowUpStatus()).toMatchObject({ revision: 0, canDraft: false, blockedBy: "disabled" });

    await w.nextEpoch({ timeZone: "America/New_York" }); await w.dueInquiries(1);
    w.clk.now = Math.floor(w.clk.now / DAY) * DAY + DAY + 2 * HOUR;
    const mq = fm(); expect(await sch(mq)).toMatchObject(runObj("stopped", "quiet_hours")); expect(mq.prompts).toHaveLength(0);
    w.clk.add(12 * HOUR); expect(await sch(mq)).toMatchObject(runObj("completed", null, { drafted: 1 }));

    await w.nextEpoch(); await w.dueInquiries(1);
    w.clk.now = Math.floor(w.clk.now / DAY) * DAY + DAY + 21 * HOUR - 60_000;
    let relL = async () => {}, held!: (p: number) => void; const pidP = new Promise<number>((r) => { held = r; });
    const lm = fm(async () => {
      const h = await w.database.pool.connect();
      relL = async () => { relL = async () => {}; await h.query("ROLLBACK"); h.release(); };
      await h.query("BEGIN");
      const q = "SELECT pg_backend_pid() AS pid FROM agent_settings WHERE tenant_id=$1 FOR UPDATE";
      held((await h.query<{ pid: number }>(q, [w.a])).rows[0]!.pid); return { subject: "H", body: "C." };
    });
    try {
      const pend = sch(lm).then((v) => v, (e: unknown) => e);
      await waitForLock(w.database.pool, await pidP); w.clk.add(60_000); await relL();
      expect(await pend).toMatchObject(runObj("stopped", "quiet_hours", { drafted: 0 }));
      expect(lm.prompts).toHaveLength(1);
      expect(await w.count("SELECT count(*) AS n FROM inbox_replies WHERE tenant_id=$1 AND drafted_by=$2 AND created_at>=$3",
        [w.a, agentActorId(w.a), new Date(w.clk.now - 60_000)])).toBe(0);
    } finally { await relL(); }

    await w.nextEpoch(); await w.dueInquiries(1); let at = w.clk.now;
    const real = directDispatch({ ...w.deps(), clock: { now: () => new Date((at += 1_000)) } }, w.a, agentActorId(w.a), agentAuthorize);
    const seen: { cmd: ActionCommand; out: Awaited<ReturnType<typeof real>> }[] = [];
    const dispatch = async (cmd: ActionCommand) => {
      const out = await real(cmd); if (cmd.actionType === "agent.followup.draft") seen.push({ cmd, out }); return out;
    };
    expect(await runFollowUps({ db: w.database.db, clock: w.clk.clock, model: fm(), config: { maxCandidatesPerRun: 1 }, dispatch },
      w.a, { key: `schedule:${randomUUID()}`, requestedBy: null })).toMatchObject(runObj("completed", null, { drafted: 1 }));
    const [ts] = await w.rows<Record<string, Date>>(
      "SELECT x.created_at AS action_at,o.created_at AS event_at,f.created_at AS decision_at,r.created_at AS reply_at,a.requested_at"
      + " FROM actions x JOIN outbox o ON o.tenant_id=x.tenant_id AND o.action_id=x.id"
      + " JOIN agent_followups f ON f.tenant_id=x.tenant_id AND f.id::text=x.payload->>'followupId'"
      + " JOIN inbox_replies r ON r.tenant_id=f.tenant_id AND r.id=f.reply_id"
      + " JOIN approvals a ON a.tenant_id=f.tenant_id AND a.id=f.approval_id WHERE x.tenant_id=$1 AND x.id=$2",
      [w.a, seen[0]!.out.actionId]);
    const { action_at: actionAt, ...rest } = ts!;
    for (const v of Object.values(rest)) expect(v).toEqual(actionAt);
    expect(await real(seen[0]!.cmd)).toEqual(seen[0]!.out);
    expect(await w.count("SELECT count(*) AS n FROM actions WHERE tenant_id=$1 AND idempotency_key=$2",
      [w.a, seen[0]!.cmd.idempotencyKey])).toBe(1);

    const cur = await o().getFollowUpStatus();
    expect((await o().updateFollowUpSettings({ ...cur.settings, maxDraftsPerDay: 5, expectedRevision: cur.revision }, randomUUID())).result)
      .toMatchObject({ revision: cur.revision + 1, settings: { maxDraftsPerDay: 5 } });
    await expectErr(o().updateFollowUpSettings({ ...cur.settings, expectedRevision: cur.revision }, randomUUID()),
      "Conflict", "stale_revision");
    for (const bad of [{ maxDraftsPerDay: 0 }, { quietStartMinute: 1440 }, { timeZone: "Mars/Olympus" }, { timeZone: "EST" }]) {
      const inp = { ...cur.settings, ...bad, expectedRevision: cur.revision + 1 };
      expect((await rejection(o().updateFollowUpSettings(inp, randomUUID()))).code).toBe("ValidationFailed");
    }
    await expect(st().updateFollowUpSettings({ ...cur.settings, expectedRevision: cur.revision + 1 }, randomUUID()))
      .rejects.toBeInstanceOf(TenantDenied);
    await expectErr(o().killFollowUp({}, `agent:start:${randomUUID()}`), "ValidationFailed");

    await w.service((tx) => tx.query("DELETE FROM agent_settings WHERE tenant_id=$1", [w.a]));
    let arrived = 0, both!: () => void; const barrier = new Promise<void>((r) => { both = r; });
    const db: typeof w.database.db = { ...w.database.db, tenant: (t, fn) => w.database.db.tenant(t, (tx) => fn(new Proxy(tx, {
      get(target, prop, recv) {
        if (prop !== "query") return Reflect.get(target, prop, recv);
        return async (sql: string, p?: unknown[]) => {
          if (typeof sql === "string" && sql.includes("INSERT INTO agent_settings (enabled")) {
            if (++arrived === 2) both(); await barrier;
          }
          return target.query(sql, p);
        };
      },
    }))) };
    const saves = await Promise.allSettled([5, 6].map((maxDraftsPerDay) => createSession({ ...w.deps(), db },
      { tenantId: w.a, actorId: w.owner }).updateFollowUpSettings({ ...BASE_FU, maxDraftsPerDay, expectedRevision: 0 }, randomUUID())));
    expect(saves.map((s) => s.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((saves.find((s) => s.status === "rejected") as PromiseRejectedResult).reason)
      .toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 1 } });
    expect(await o().getFollowUpStatus()).toMatchObject({ revision: 1 });

    await w.dueInquiries(2); const mr = fm(), key = randomUUID();
    const first = await w.agent(mr).runForMember({ tenantId: w.a, actorId: w.owner }, {}, key);
    expect([await w.agent(mr).runForMember({ tenantId: w.a, actorId: w.owner }, {}, key), mr.prompts.length]).toEqual([first, 2]);
    const page = await st().listFollowUpRuns({ limit: 1 });
    expect(page.items).toEqual([expect.objectContaining({ id: first.id, drafted: 2 })]);
    expect((await st().listFollowUpRuns({ limit: 1, cursor: page.nextCursor! })).items[0]?.id).not.toBe(first.id);
    expect(await st().getFollowUpRun(first.id)).toEqual(first);
    for (const sql of [
      "UPDATE agent_runs SET status='running',finished_at=NULL,considered=999,drafted=999,skipped=999 WHERE tenant_id=$1 AND id=$2",
      "UPDATE agent_runs SET drafted=0 WHERE tenant_id=$1 AND id=$2",
      "UPDATE agent_runs SET status='stopped',stop_reason='daily_cap' WHERE tenant_id=$1 AND id=$2",
    ]) await expect(w.runA(sql, [w.a, first.id])).rejects.toMatchObject({ code: "23514", constraint: "agent_runs_guard" });

    const b = w.session(w.ownerB, w.b);
    await expectErr(b.getFollowUpRun(first.id), "NotFound");
    expect((await b.listFollowUpRuns({})).items.some((i) => i.id === first.id)).toBe(false);
    await b.updateFollowUpSettings({ ...BASE_FU, expectedRevision: (await b.getFollowUpStatus()).revision }, randomUUID());
    const fresh = await w.inquiry("Only In A"); w.clk.add(25 * HOUR);
    const bm = fm(), bRun = await w.agent(bm).runScheduled(w.b, randomUUID());
    expect([bRun.considered, bRun.drafted, bm.prompts.length]).toEqual([0, 0, 0]);
    const fid = randomUUID();
    await expect(asAg(w.b)(mkCmd(w.b, "agent.followup.draft", "agent_followup", fid, { followupId: fid, runId: bRun.id,
      intakeItemId: fresh.itemId, contactId: fresh.contactId, replyId: randomUUID(), approvalId: randomUUID(),
      subject: "Hi", body: "Hello" }))).rejects.toBeInstanceOf(TenantDenied);
    for (const t of ["agent_settings", "agent_runs", "agent_followups"]) {
      expect((await w.runB(`SELECT 1 FROM ${t} WHERE tenant_id=$1`, [w.a])).rowCount, t).toBe(0);
    }
    expect(await sch()).toMatchObject({ drafted: 1 });
  });
});
