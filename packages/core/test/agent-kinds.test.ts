import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionError, AGENT_KINDS, Conflict, TenantDenied, ValidationFailed, type AgentKind } from "@zs/contracts";
import {
  FAKE_MODEL_ID, FAKE_MODEL_PRICES, agentActorId, agentAuthorizeFor, assertKindModel, createDeepSeekModel,
  createFakeFollowUpModel as fm, createFollowUpAgent, createFollowUpModel, createHangingFollowUpModel,
  directDispatch, followUpRunId, runFollowUps, stalledRuns, worstCase,
} from "../src/index.js";
import { reserveModelCall } from "../src/agents/cost.js";
import { HOUR, eq, expectAll, expectErr, match, mkCmd, openFollowUpWorld, rejection, staleErr, uid } from "./edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>, epoch = 0;
const calls = (runId?: string) => w.rows<{
  outcome: string; model: string; input_tokens: number; output_tokens: number; cost_micros: string; lane: string;
}>("SELECT outcome,model,lane,input_tokens,output_tokens,cost_micros::text FROM agent_model_calls"
  + " WHERE tenant_id=$1 AND ($2::uuid IS NULL OR run_id=$2) AND created_at>=$3 ORDER BY created_at,call_key",
[w.a, runId ?? null, new Date(epoch)]);
const runTot = (id: string) => w.one<{ model: string | null; input_tokens: number; output_tokens: number; cost_micros: string }>(
  "SELECT model,input_tokens,output_tokens,cost_micros::text FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, id]);
const costOf = (i: number, o: number) => Math.ceil((i * 350_000 + o * 750_000) / 1_000_000);
const warnN = () => w.cnt("outbox", "tenant_id=$1 AND event_type='agent.cost_warning'", [w.a]);
const runSt = async (id: string) =>
  (await w.one<{ status: string }>("SELECT status FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, id])).status;

async function openStalled() {
  await w.dueInquiries(3);
  const real = w.agDisp(), key = `schedule:${uid()}`; let drafts = 0;
  const flaky = async (c: Parameters<typeof real>[0]) => {
    if (c.actionType === "agent.followup.draft" && ++drafts === 2) throw new Error("connection lost");
    return real(c);
  };
  await expect(runFollowUps({ db: w.database.db, clock: w.clk.clock, model: fm(), config: { maxCandidatesPerRun: 3 },
    dispatch: flaky, report: () => undefined }, w.a, { key, requestedBy: null })).rejects.toThrow("connection lost");
  return { runId: followUpRunId(w.a, key), real };
}

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z"); });
afterAll(() => w?.close());
beforeEach(async () => { epoch = await w.nextEpoch({ maxCostMicrosPerDay: 10_000_000 }); });

describe("usage, cost caps and stalled runs (G-15..G-17)", () => {
  it("aborts hanging model at worst case, bills next call, enforces cap, warns once/date", async () => {
    await w.dueInquiries(1);
    const t0 = Date.now(), r1 = await w.sch(createHangingFollowUpModel(), 5, 40);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r1).toMatchObject({ status: "completed", considered: 1, drafted: 0, skipped: 1, stopReason: null,
      decisions: [expect.objectContaining({ outcome: "skipped", reason: "model_error" })] });
    const [ab] = await calls(r1.id), worst = Number(ab!.cost_micros);
    expect(ab).toMatchObject({ outcome: "error", model: "fake-follow-up", lane: "personal_data" });
    expect(worst).toBeGreaterThan(400);
    await match(runTot(r1.id), { model: "fake-follow-up", input_tokens: 1435, output_tokens: 600, cost_micros: String(worst) });
    w.clk.add(25 * HOUR);
    const r2 = await w.sch(fm(), 5, 40), spent = costOf(120, 60);
    expect(r2).toMatchObject({ drafted: 1 });
    await eq(runTot(r2.id), { model: "fake-follow-up", input_tokens: 120, output_tokens: 60, cost_micros: String(spent) });
    expect(await calls(r2.id)).toEqual([
      expect.objectContaining({ outcome: "ok", input_tokens: 120, output_tokens: 60, cost_micros: String(spent) }),
    ]);
    await w.configure({ maxCostMicrosPerDay: spent + 1 });
    await match(w.o().getFollowUpStatus(), { costSpentMicros: spent, costCapMicros: spent + 1, costWarning: true, canDraft: true });
    await w.inquiry("Third"); w.clk.add(25 * HOUR);
    const m = fm(), r3 = await w.sch(m, 5, 40);
    expect(r3).toMatchObject({ status: "stopped", stopReason: "cost_cap", considered: 0, drafted: 0 });
    expect([m.prompts.length, (await calls(r3.id)).length]).toEqual([0, 0]);
    await w.configure({ maxCostMicrosPerDay: 0 });
    await match(w.o().getFollowUpStatus(), { canDraft: false, blockedBy: "cost_cap" });
    await match(w.sch(m, 5, 40), { status: "stopped", stopReason: "cost_cap" });
    expect(m.prompts).toHaveLength(0);
    epoch = await w.nextEpoch({ maxCostMicrosPerDay: 1_000 });
    const w0 = await warnN(); await w.dueInquiries(2);
    await w.sch(fm(), 1); await eq(warnN(), w0 + 1);
    await w.sch(fm(), 1); await eq(warnN(), w0 + 1);
    const ev = await w.one<{ payload: object }>("SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='agent.cost_warning'", [w.a]);
    const localDate = new Date(w.clk.now).toISOString().slice(0, 10);
    expect(ev.payload).toMatchObject({ agentKind: "inquiry_followup", localDate, capMicros: 1_000 });
    w.clk.add(26 * HOUR); await w.inquiry("Next day"); w.clk.add(25 * HOUR);
    await w.sch(fm(), 1); await eq(warnN(), w0 + 2);
    await match(w.o().getAgentKindStatus("review_request"), { costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false });
  });

  it("reserves pre-call, skips calls over cap and refuses unpriced or wrong-lane models", async () => {
    await w.dueInquiries(1);
    let during: Awaited<ReturnType<typeof calls>> = [];
    await w.sch(fm(async () => { during = await calls(); return { subject: "Hi", body: "Ok." }; }), 5);
    expect(during).toEqual([expect.objectContaining({ outcome: "started" })]);
    expect(Number(during[0]!.cost_micros)).toBeGreaterThan(costOf(120, 60));
    expect(Number((await calls())[0]!.cost_micros)).toBe(costOf(120, 60));
    await w.configure({ maxCostMicrosPerDay: 50 }); await w.dueInquiries(1);
    const idle = fm(), n0 = (await calls()).length;
    await match(w.sch(idle, 5), { status: "stopped", stopReason: "cost_cap", considered: 0 });
    expect([idle.prompts.length, (await calls()).length]).toEqual([0, n0]);
    const unpriced = fm();
    expect(() => createFollowUpAgent(w.deps(), { model: unpriced, maxCandidatesPerRun: 1, modelPrices: {} })).toThrow(ValidationFailed);
    const ds = createFollowUpModel(createDeepSeekModel({ apiKey: "k", fetch: () => Promise.reject(new Error("no net")) }) as never);
    const p = { "deepseek-flash": { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 } };
    expect(() => createFollowUpAgent(w.deps(), { model: ds, maxCandidatesPerRun: 1, modelPrices: p })).toThrow(/personal_data/);
    expect(() => assertKindModel("inquiry_followup", { lane: "personal_data", model: "fake-follow-up" }, FAKE_MODEL_PRICES)).not.toThrow();
    await expect(runFollowUps({ db: w.database.db, clock: w.clk.clock, model: unpriced, config: { maxCandidatesPerRun: 1 },
      modelPrices: {}, dispatch: () => Promise.reject(new Error("unreachable")) }, w.a, { key: "k", requestedBy: null }))
      .rejects.toBeInstanceOf(ValidationFailed);
  });

  it("closes stalled runs idempotently, refuses late steps, mid-call stalls and cross-kind/tenant stalls", async () => {
    const { runId, real } = await openStalled(), ag = w.agent(fm(), 3);
    await eq(w.service((tx) => stalledRuns(tx, w.clk.clock.now(), 15 * 60_000)), []);
    w.clk.add(16 * 60_000);
    await eq(w.service((tx) => stalledRuns(tx, w.clk.clock.now(), 15 * 60_000)),
      [{ tenantId: w.a, runId, agentKind: "inquiry_followup" }]);
    const closed = await ag.stallRun(w.a, runId);
    expect(closed).toMatchObject({ status: "stopped", stopReason: "stalled", considered: 2, drafted: 2, skipped: 0 });
    expect([Number((await runTot(runId)).cost_micros), await ag.stallRun(w.a, runId)]).toEqual([3 * costOf(120, 60), closed]);
    const item = await w.one<{ id: string; contact_id: string }>(
      "SELECT i.id,i.contact_id FROM intake_items i WHERE i.tenant_id=$1 AND NOT EXISTS"
      + " (SELECT 1 FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id) ORDER BY i.id LIMIT 1", [w.a]);
    const fid = uid();
    const late = await rejection(real(mkCmd(w.a, "agent.followup.skip", "agent_followup", fid,
      { followupId: fid, runId, intakeItemId: item.id, contactId: item.contact_id, reason: "suppressed" }, `agent:late:${fid}`)));
    expect(late).toBeInstanceOf(Conflict); expect(late.details).toMatchObject({ reason: "run_closed" });
    epoch = await w.nextEpoch({ maxCostMicrosPerDay: 10_000_000 });
    await w.dueInquiries(1);
    const done = await ag.runScheduled(w.a, uid());
    await match(ag.stallRun(w.a, done.id), { status: "completed", stopReason: null, drafted: 1 });
    const worst = worstCase(FAKE_MODEL_PRICES, fm(), fm().request({ businessName: "B" } as never));
    await eq(w.database.db.tenant(w.a, (tx) => reserveModelCall(tx, w.a, {
      callKeyBase: `agent:inquiry_followup:model:${done.id}:late`, runId: done.id, kind: "inquiry_followup",
      subjectId: uid(), lane: "personal_data", model: FAKE_MODEL_ID,
    }, worst, w.clk.clock.now)), { status: "run_closed" });
    await w.dueInquiries(1);
    const key = `schedule:${uid()}`, midId = followUpRunId(w.a, key);
    const mid = await runFollowUps({
      db: w.database.db, clock: w.clk.clock, config: { maxCandidatesPerRun: 3 }, dispatch: w.agDisp(), report: () => undefined,
      model: fm(async () => { await ag.stallRun(w.a, midId); return { subject: "Hi", body: "Ok." }; }),
    }, w.a, { key, requestedBy: null });
    expect(mid).toMatchObject({ status: "stopped", stopReason: "stalled", considered: 0, drafted: 0 });
    const [mc] = await calls(midId);
    expect([mc!.outcome, Number((await runTot(midId)).cost_micros),
      await w.rows("SELECT 1 FROM agent_decisions WHERE tenant_id=$1 AND run_id=$2", [w.a, midId])])
      .toEqual(["started", Number(mc!.cost_micros), []]);
    const otherRun = uid();
    await w.service((tx) => tx.query(
      "INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions) VALUES ($1,$2,'review_request',$3,3)",
      [w.a, otherRun, w.clk.clock.now()]));
    await expect(w.agDisp()(mkCmd(w.a, "agent.run.finish", "agent_run", otherRun,
      { runId: otherRun, stopReason: null }, `agent:finish:${otherRun}`))).rejects.toBeInstanceOf(TenantDenied);
    await eq(runSt(otherRun), "running");
    const open = (await openStalled()).runId;
    await expectAll((["inquiry_followup", "review_request"] as AgentKind[]).map((k) => () => w.agDisp(w.a, "review_request")(
      mkCmd(w.a, "agent.run.stall", "agent_run", open, { runId: open, agentKind: k }, `agent:${k}:stall:${open}`))), TenantDenied);
    await eq(runSt(open), "running");
    await expect(w.agDisp(w.b)(mkCmd(w.b, "agent.run.stall", "agent_run", open,
      { runId: open, agentKind: "inquiry_followup" }, `agent:x:${open}`))).rejects.toBeInstanceOf(ActionError);
  });
});

describe("agent kinds and runtime role tables (G-14, G-15)", () => {
  it("isolates per-kind switches, kills, validation, cross-kind principals and DB guards", async () => {
    const o = w.o();
    for (const k of AGENT_KINDS.filter((x) => x !== "inquiry_followup")) {
      await match(o.getAgentKindStatus(k),
        { agentKind: k, canRun: false, blockedBy: "disabled", revision: 0, killed: null, settings: { enabled: false } });
    }
    const rev = await o.getAgentKindStatus("review_request");
    await match((await o.updateAgentKindSettings("review_request", {
      ...rev.settings, enabled: true, quietStartMinute: 0, quietEndMinute: 0,
      config: { timingHours: 48, reviewUrl: "https://reviews.example.test/halden" }, expectedRevision: rev.revision,
    }, uid())).result, {
      canRun: true, blockedBy: null, revision: 1,
      settings: { enabled: true, config: { timingHours: 48, lookbackDays: 7, contactWindowDays: 180, maxSendsPerDay: 20 } },
    });
    expect((await o.getAgentKindStatus("appointment_reminder")).canRun).toBe(false);
    await match((await w.st().killAgentKind("review_request", { note: "Too chatty" }, uid())).result,
      { canRun: false, blockedBy: "tenant_killed", killed: { by: w.staff, note: "Too chatty" } });
    await match(o.getFollowUpStatus(), { canDraft: true, killed: null });
    await expect(w.st().resumeAgentKind("review_request", {}, uid())).rejects.toBeInstanceOf(TenantDenied);
    await match((await o.resumeAgentKind("review_request", {}, uid())).result, { canRun: true, killed: null });
    await o.killFollowUp({ note: "Stop" }, uid());
    expect((await o.getAgentKindStatus("review_request")).canRun).toBe(true);
    const doc = await o.getAgentKindStatus("document_intake");
    const upd = (b: Record<string, unknown>, k = "document_intake") =>
      o.updateAgentKindSettings(k, { ...doc.settings, expectedRevision: doc.revision, ...b }, uid());
    await expectAll([
      ...([[{ config: { maxPagesPerDocument: 500 } }, "document_intake"], [{ config: { sendLimit: 5 } }, "document_intake"],
        [{ config: { maxPagesPerDocument: 10 } }, "inquiry_followup"], [{}, "not_a_kind"]] as const).map(([b, k]) => () => upd(b, k)),
      () => o.killAgentKind("inquiry_followup", {}, uid()),
    ], "ValidationFailed");
    await expectErr(upd({ enabled: true, config: { maxPagesPerDocument: 10 } }), "Conflict", "kind_not_available");
    await expectErr(upd({ enabled: true, config: {}, expectedRevision: 0 }, "voice_receptionist"), "Conflict", "kind_not_available");
    await upd({ enabled: false, config: { maxPagesPerDocument: 10 } });
    await staleErr(upd({ config: {} }), 1);
    const warn = { agentKind: "review_request", localDate: "2026-11-20" };
    await expectAll([
      ...([
        ["review_request", "agent.cost.warn", { agentKind: "inquiry_followup", localDate: "2026-11-20" }, "agent_settings", w.a],
        ["review_request", "agent.run.start", { runId: uid() }, "agent_run", uid()],
        ["review_request", "agent.followup.draft", {}, "agent_followup", uid()],
        ["inquiry_followup", "agent.kind.kill", { agentKind: "review_request" }, "agent_settings", w.a],
      ] as const).map(([k, act, p, t, id]) => () => w.agDisp(w.a, k)(mkCmd(w.a, act, t, id, p, `agent:d:${uid()}`))),
      () => directDispatch(w.deps(), w.a, agentActorId(w.a), agentAuthorizeFor("review_request"))(
        mkCmd(w.a, "agent.cost.warn", "agent_settings", w.a, warn, `agent:d:${uid()}`)),
    ], TenantDenied);
    await expect(w.agDisp(w.a, "review_request")(mkCmd(w.a, "agent.cost.warn", "agent_settings", w.a, warn, `agent:d:${uid()}`)))
      .resolves.toBeDefined();
    const runId = uid(), cid = uid(), did = uid(), callId = uid();
    const callKey = `agent:review_request:model:${runId}:${did}:0`, ts = new Date(w.clk.now);
    await w.service(async (tx) => {
      await tx.query("INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions)"
        + " VALUES ($1,$2,'review_request',$3,5)", [w.a, runId, ts]);
      await tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,created_at,updated_at)"
        + " VALUES ($1,$2,'Kai',$3,$3)", [w.a, cid, ts]);
    });
    const insDec = "INSERT INTO agent_decisions (tenant_id,id,run_id,agent_kind,subject_type,subject_id";
    await w.runA(`${insDec},contact_id,outcome,reason,created_at)`
      + " VALUES ($1,$2,$3,'review_request','booking',$4,$5,'skipped','suppressed',$6)", [w.a, did, runId, uid(), cid, ts]);
    const ins = "INSERT INTO agent_model_calls (tenant_id,id,call_key";
    const cols = ",agent_kind,lane,model,input_tokens,output_tokens,cost_micros,outcome,created_at)";
    await w.runA(`${ins},run_id,subject_id${cols}`
      + " VALUES ($1,$2,$3,$4,$5,'review_request','personal_data','fake-follow-up',10,10,100,'started',$6)",
    [w.a, callId, callKey, runId, did, ts]);
    await w.runA("UPDATE agent_model_calls SET outcome='ok',cost_micros=7 WHERE tenant_id=$1 AND id=$2", [w.a, callId]);
    for (const [sql, p] of [
      ["UPDATE agent_decisions SET reason='no_address' WHERE tenant_id=$1 AND id=$2", [w.a, did]],
      ["DELETE FROM agent_decisions WHERE tenant_id=$1 AND id=$2", [w.a, did]],
      [`${insDec},outcome,reason,created_at) VALUES ($1,$2,$3,'document_intake','document',$4,'skipped','too_long',$5)`,
        [w.a, uid(), runId, uid(), ts]],
      [`${ins}${cols} VALUES ($1,$2,$3,'review_request','personal_data','fake-follow-up',1,1,1,'started',$4)`, [w.a, uid(), callKey, ts]],
      ["UPDATE agent_model_calls SET cost_micros=1 WHERE tenant_id=$1 AND id=$2", [w.a, callId]],
      ["UPDATE agent_model_calls SET lane='no_personal_data' WHERE tenant_id=$1 AND id=$2", [w.a, callId]],
      ["DELETE FROM agent_model_calls WHERE tenant_id=$1 AND id=$2", [w.a, callId]],
    ] as const) await expect(w.runA(sql, [...p])).rejects.toThrow();
    expect((await w.runB("SELECT 1 FROM agent_model_calls UNION ALL SELECT 1 FROM agent_decisions")).rows).toHaveLength(0);
  });
});
