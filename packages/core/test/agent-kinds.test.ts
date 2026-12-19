// M6 agent kinds, usage/cost caps, stalled runs and model port (G-14..G-18) under the runtime role.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionError, AGENT_KINDS, Conflict, TenantDenied, ValidationFailed, type AgentKind } from "@zs/contracts";
import {
  FAKE_MODEL_ID, FAKE_MODEL_PRICES, agentActorId, agentAuthorize, agentAuthorizeFor, assertKindModel,
  createDeepSeekModel, createFakeFollowUpModel, createFollowUpAgent, createFollowUpModel,
  createHangingFollowUpModel, directDispatch, followUpRunId, runFollowUps, stalledRuns, worstCase,
} from "../src/index.js";
import { reserveModelCall } from "../src/agents/cost.js";
import { HOUR, expectErr, mkCmd, openFollowUpWorld, rejection } from "./edge-helpers.js";

let w: Awaited<ReturnType<typeof openFollowUpWorld>>, epoch = 0;
const calls = (runId?: string) => w.rows<{
  outcome: string; model: string; input_tokens: number; output_tokens: number; cost_micros: string; lane: string;
}>("SELECT outcome,model,lane,input_tokens,output_tokens,cost_micros::text FROM agent_model_calls"
  + " WHERE tenant_id=$1 AND ($2::uuid IS NULL OR run_id=$2) AND created_at>=$3 ORDER BY created_at,call_key",
[w.a, runId ?? null, new Date(epoch)]);
const runTot = async (id: string) => (await w.rows<{
  model: string | null; input_tokens: number; output_tokens: number; cost_micros: string;
}>("SELECT model,input_tokens,output_tokens,cost_micros::text FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, id]))[0]!;
const costOf = (i: number, o: number) => Math.ceil((i * 350_000 + o * 750_000) / 1_000_000);
const warnN = () => w.count("SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type='agent.cost_warning'", [w.a]);
const runSt = async (id: string) =>
  (await w.rows<{ status: string }>("SELECT status FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, id]))[0]!.status;
const agDisp = (t = w.a, k?: AgentKind) =>
  directDispatch(w.deps(), t, agentActorId(t, k), k ? agentAuthorizeFor(k) : agentAuthorize);

async function openStalled() {
  await w.dueInquiries(3);
  const real = agDisp(), key = `schedule:${randomUUID()}`;
  let drafts = 0;
  const flaky = async (c: Parameters<typeof real>[0]) => {
    if (c.actionType === "agent.followup.draft" && ++drafts === 2) throw new Error("connection lost");
    return real(c);
  };
  await expect(runFollowUps({
    db: w.database.db, clock: w.clk.clock, model: createFakeFollowUpModel(),
    config: { maxCandidatesPerRun: 3 }, dispatch: flaky, report: () => undefined,
  }, w.a, { key, requestedBy: null })).rejects.toThrow("connection lost");
  return { runId: followUpRunId(w.a, key), real };
}

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z"); });
afterAll(() => w?.close());
beforeEach(async () => { epoch = await w.nextEpoch({ maxCostMicrosPerDay: 10_000_000 }); });

describe("usage, cost caps and stalled runs (G-15..G-17)", () => {
  it("aborts hanging model at worst case, bills next call, enforces cap, warns once/date", async () => {
    await w.dueInquiries(1);
    const t0 = Date.now(), r1 = await w.agent(createHangingFollowUpModel(), 5, 40).runScheduled(w.a, randomUUID());
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r1).toMatchObject({ status: "completed", considered: 1, drafted: 0, skipped: 1, stopReason: null });
    expect(r1.decisions).toEqual([expect.objectContaining({ outcome: "skipped", reason: "model_error" })]);
    const [ab] = await calls(r1.id), worst = Number(ab!.cost_micros);
    expect(ab).toMatchObject({ outcome: "error", model: "fake-follow-up", lane: "personal_data" });
    expect(worst).toBeGreaterThan(400);
    expect(await runTot(r1.id))
      .toMatchObject({ model: "fake-follow-up", input_tokens: 1243, output_tokens: 600, cost_micros: String(worst) });

    w.clk.add(25 * HOUR);
    const r2 = await w.agent(createFakeFollowUpModel(), 5, 40).runScheduled(w.a, randomUUID()), spent = costOf(120, 60);
    expect(r2).toMatchObject({ drafted: 1 });
    expect(await runTot(r2.id)).toEqual({ model: "fake-follow-up", input_tokens: 120, output_tokens: 60, cost_micros: String(spent) });
    expect(await calls(r2.id)).toEqual([
      expect.objectContaining({ outcome: "ok", input_tokens: 120, output_tokens: 60, cost_micros: String(spent) }),
    ]);

    await w.configure({ maxCostMicrosPerDay: spent + 1 });
    expect(await w.session(w.owner).getFollowUpStatus())
      .toMatchObject({ costSpentMicros: spent, costCapMicros: spent + 1, costWarning: true, canDraft: true });
    await w.inquiry("Third"); w.clk.add(25 * HOUR);
    const m = createFakeFollowUpModel(), r3 = await w.agent(m, 5, 40).runScheduled(w.a, randomUUID());
    expect(r3).toMatchObject({ status: "stopped", stopReason: "cost_cap", considered: 0, drafted: 0 });
    expect([m.prompts.length, (await calls(r3.id)).length]).toEqual([0, 0]);
    await w.configure({ maxCostMicrosPerDay: 0 });
    expect(await w.session(w.owner).getFollowUpStatus()).toMatchObject({ canDraft: false, blockedBy: "cost_cap" });
    expect(await w.agent(m, 5, 40).runScheduled(w.a, randomUUID())).toMatchObject({ status: "stopped", stopReason: "cost_cap" });
    expect(m.prompts).toHaveLength(0);

    epoch = await w.nextEpoch({ maxCostMicrosPerDay: 900 });
    const w0 = await warnN(); await w.dueInquiries(2);
    await w.agent(createFakeFollowUpModel(), 1).runScheduled(w.a, randomUUID()); expect(await warnN()).toBe(w0 + 1);
    await w.agent(createFakeFollowUpModel(), 1).runScheduled(w.a, randomUUID()); expect(await warnN()).toBe(w0 + 1);
    const [ev] = await w.rows<{ payload: object }>(
      "SELECT payload FROM outbox WHERE tenant_id=$1 AND event_type='agent.cost_warning'", [w.a]);
    const localDate = new Date(w.clk.now).toISOString().slice(0, 10);
    expect(ev!.payload).toMatchObject({ agentKind: "inquiry_followup", localDate, capMicros: 900 });
    w.clk.add(26 * HOUR); await w.inquiry("Next day"); w.clk.add(25 * HOUR);
    await w.agent(createFakeFollowUpModel(), 1).runScheduled(w.a, randomUUID()); expect(await warnN()).toBe(w0 + 2);
    expect(await w.session(w.owner).getAgentKindStatus("review_request"))
      .toMatchObject({ costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false });
  });

  it("reserves pre-call, skips calls over cap and refuses unpriced or wrong-lane models", async () => {
    await w.dueInquiries(1);
    let during: Awaited<ReturnType<typeof calls>> = [];
    await w.agent(createFakeFollowUpModel(async () => { during = await calls(); return { subject: "Hi", body: "Ok." }; }), 5)
      .runScheduled(w.a, randomUUID());
    expect(during).toEqual([expect.objectContaining({ outcome: "started" })]);
    expect(Number(during[0]!.cost_micros)).toBeGreaterThan(costOf(120, 60));
    expect(Number((await calls())[0]!.cost_micros)).toBe(costOf(120, 60));
    await w.configure({ maxCostMicrosPerDay: 50 }); await w.dueInquiries(1);
    const idle = createFakeFollowUpModel(), n0 = (await calls()).length;
    expect(await w.agent(idle, 5).runScheduled(w.a, randomUUID()))
      .toMatchObject({ status: "stopped", stopReason: "cost_cap", considered: 0 });
    expect([idle.prompts.length, (await calls()).length]).toEqual([0, n0]);
    const unpriced = createFakeFollowUpModel();
    expect(() => createFollowUpAgent(w.deps(), { model: unpriced, maxCandidatesPerRun: 1, modelPrices: {} })).toThrow(ValidationFailed);
    const ds = createFollowUpModel(createDeepSeekModel({ apiKey: "k", fetch: () => Promise.reject(new Error("no net")) }) as never);
    const p = { "deepseek-flash": { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 } };
    expect(() => createFollowUpAgent(w.deps(), { model: ds, maxCandidatesPerRun: 1, modelPrices: p })).toThrow(/personal_data/);
    expect(() => assertKindModel("inquiry_followup", { lane: "personal_data", model: "fake-follow-up" }, FAKE_MODEL_PRICES)).not.toThrow();
    await expect(runFollowUps({
      db: w.database.db, clock: w.clk.clock, model: unpriced, config: { maxCandidatesPerRun: 1 }, modelPrices: {},
      dispatch: () => Promise.reject(new Error("unreachable")),
    }, w.a, { key: "k", requestedBy: null })).rejects.toBeInstanceOf(ValidationFailed);
  });

  it("closes stalled runs idempotently, refuses late steps, mid-call stalls and cross-kind/tenant stalls", async () => {
    const { runId, real } = await openStalled(), ag = w.agent(createFakeFollowUpModel(), 3);
    expect(await w.service((tx) => stalledRuns(tx, w.clk.clock.now(), 15 * 60_000))).toEqual([]);
    w.clk.add(16 * 60_000);
    expect(await w.service((tx) => stalledRuns(tx, w.clk.clock.now(), 15 * 60_000)))
      .toEqual([{ tenantId: w.a, runId, agentKind: "inquiry_followup" }]);
    const closed = await ag.stallRun(w.a, runId);
    expect(closed).toMatchObject({ status: "stopped", stopReason: "stalled", considered: 2, drafted: 2, skipped: 0 });
    expect(Number((await runTot(runId)).cost_micros)).toBe(3 * costOf(120, 60));
    expect(await ag.stallRun(w.a, runId)).toEqual(closed);
    const [item] = await w.rows<{ id: string; contact_id: string }>(
      "SELECT i.id,i.contact_id FROM intake_items i WHERE i.tenant_id=$1 AND NOT EXISTS"
      + " (SELECT 1 FROM agent_followups f WHERE f.tenant_id=i.tenant_id AND f.intake_item_id=i.id) ORDER BY i.id LIMIT 1", [w.a]);
    const fid = randomUUID();
    const late = await rejection(real(mkCmd(w.a, "agent.followup.skip", "agent_followup", fid,
      { followupId: fid, runId, intakeItemId: item!.id, contactId: item!.contact_id, reason: "suppressed" }, `agent:late:${fid}`)));
    expect(late).toBeInstanceOf(Conflict); expect(late.details).toMatchObject({ reason: "run_closed" });

    epoch = await w.nextEpoch({ maxCostMicrosPerDay: 10_000_000 });
    await w.dueInquiries(1);
    const done = await ag.runScheduled(w.a, randomUUID());
    expect(await ag.stallRun(w.a, done.id)).toMatchObject({ status: "completed", stopReason: null, drafted: 1 });
    const worst = worstCase(FAKE_MODEL_PRICES, FAKE_MODEL_ID, createFakeFollowUpModel().request({ businessName: "B" } as never));
    expect(await w.database.db.tenant(w.a, (tx) => reserveModelCall(tx, w.a, {
      callKeyBase: `agent:inquiry_followup:model:${done.id}:late`, runId: done.id, kind: "inquiry_followup",
      subjectId: randomUUID(), lane: "personal_data", model: FAKE_MODEL_ID,
    }, worst, w.clk.clock.now()))).toEqual({ status: "run_closed" });

    await w.dueInquiries(1);
    const key = `schedule:${randomUUID()}`, midId = followUpRunId(w.a, key);
    const mid = await runFollowUps({
      db: w.database.db, clock: w.clk.clock, config: { maxCandidatesPerRun: 3 }, dispatch: agDisp(), report: () => undefined,
      model: createFakeFollowUpModel(async () => { await ag.stallRun(w.a, midId); return { subject: "Hi", body: "Ok." }; }),
    }, w.a, { key, requestedBy: null });
    expect(mid).toMatchObject({ status: "stopped", stopReason: "stalled", considered: 0, drafted: 0 });
    const [mc] = await calls(midId);
    expect([mc!.outcome, Number((await runTot(midId)).cost_micros)]).toEqual(["started", Number(mc!.cost_micros)]);
    expect(await w.rows("SELECT 1 FROM agent_decisions WHERE tenant_id=$1 AND run_id=$2", [w.a, midId])).toEqual([]);

    const otherRun = randomUUID();
    await w.service((tx) => tx.query(
      "INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions) VALUES ($1,$2,'review_request',$3,3)",
      [w.a, otherRun, w.clk.clock.now()]));
    await expect(agDisp()(mkCmd(w.a, "agent.run.finish", "agent_run", otherRun,
      { runId: otherRun, stopReason: null }, `agent:finish:${otherRun}`))).rejects.toBeInstanceOf(TenantDenied);
    expect(await runSt(otherRun)).toBe("running");

    const open = (await openStalled()).runId;
    for (const k of ["inquiry_followup", "review_request"] as AgentKind[]) {
      await expect(agDisp(w.a, "review_request")(mkCmd(w.a, "agent.run.stall", "agent_run", open,
        { runId: open, agentKind: k }, `agent:${k}:stall:${open}`))).rejects.toBeInstanceOf(TenantDenied);
    }
    expect(await runSt(open)).toBe("running");
    await expect(agDisp(w.b)(mkCmd(w.b, "agent.run.stall", "agent_run", open,
      { runId: open, agentKind: "inquiry_followup" }, `agent:x:${open}`))).rejects.toBeInstanceOf(ActionError);
  });
});

describe("agent kinds and runtime role tables (G-14, G-15)", () => {
  it("isolates per-kind switches, kills, validation, cross-kind principals and DB guards", async () => {
    const o = w.session(w.owner);
    for (const k of AGENT_KINDS.filter((x) => x !== "inquiry_followup")) {
      expect(await o.getAgentKindStatus(k))
        .toMatchObject({ agentKind: k, canRun: false, blockedBy: "disabled", revision: 0, killed: null, settings: { enabled: false } });
    }
    const rev = await o.getAgentKindStatus("review_request");
    expect((await o.updateAgentKindSettings("review_request", {
      ...rev.settings, enabled: true, quietStartMinute: 0, quietEndMinute: 0,
      config: { timingHours: 48, reviewUrl: "https://reviews.example.test/halden" }, expectedRevision: rev.revision,
    }, randomUUID())).result).toMatchObject({
      canRun: true, blockedBy: null, revision: 1,
      settings: { enabled: true, config: { timingHours: 48, lookbackDays: 7, contactWindowDays: 180, maxSendsPerDay: 20 } },
    });
    expect((await o.getAgentKindStatus("appointment_reminder")).canRun).toBe(false);
    expect((await w.session(w.staff).killAgentKind("review_request", { note: "Too chatty" }, randomUUID())).result)
      .toMatchObject({ canRun: false, blockedBy: "tenant_killed", killed: { by: w.staff, note: "Too chatty" } });
    expect(await o.getFollowUpStatus()).toMatchObject({ canDraft: true, killed: null });
    await expect(w.session(w.staff).resumeAgentKind("review_request", {}, randomUUID())).rejects.toBeInstanceOf(TenantDenied);
    expect((await o.resumeAgentKind("review_request", {}, randomUUID())).result).toMatchObject({ canRun: true, killed: null });
    await o.killFollowUp({ note: "Stop" }, randomUUID());
    expect((await o.getAgentKindStatus("review_request")).canRun).toBe(true);

    const doc = await o.getAgentKindStatus("document_intake");
    const upd = (b: Record<string, unknown>, k = "document_intake") =>
      o.updateAgentKindSettings(k, { ...doc.settings, expectedRevision: doc.revision, ...b }, randomUUID());
    for (const [b, k] of [
      [{ config: { maxPagesPerDocument: 500 } }, "document_intake"], [{ config: { sendLimit: 5 } }, "document_intake"],
      [{ config: { maxPagesPerDocument: 10 } }, "inquiry_followup"], [{}, "not_a_kind"],
    ] as const) await expectErr(upd(b, k), "ValidationFailed");
    await expectErr(o.killAgentKind("inquiry_followup", {}, randomUUID()), "ValidationFailed");
    await expectErr(upd({ enabled: true, config: { maxPagesPerDocument: 10 } }), "Conflict", "kind_not_available");
    await upd({ enabled: false, config: { maxPagesPerDocument: 10 } });
    expect((await rejection(upd({ config: {} }))).details).toMatchObject({ reason: "stale_revision", currentRevision: 1 });

    for (const [k, act, p, t, id] of [
      ["review_request", "agent.cost.warn", { agentKind: "inquiry_followup", localDate: "2026-11-20" }, "agent_settings", w.a],
      ["review_request", "agent.run.start", { runId: randomUUID() }, "agent_run", randomUUID()],
      ["review_request", "agent.followup.draft", {}, "agent_followup", randomUUID()],
      ["inquiry_followup", "agent.kind.kill", { agentKind: "review_request" }, "agent_settings", w.a],
    ] as const) await expect(agDisp(w.a, k)(mkCmd(w.a, act, t, id, p, `agent:d:${randomUUID()}`))).rejects.toBeInstanceOf(TenantDenied);
    const imp = directDispatch(w.deps(), w.a, agentActorId(w.a), agentAuthorizeFor("review_request"));
    const warn = { agentKind: "review_request", localDate: "2026-11-20" };
    await expect(imp(mkCmd(w.a, "agent.cost.warn", "agent_settings", w.a, warn, `agent:d:${randomUUID()}`)))
      .rejects.toBeInstanceOf(TenantDenied);
    await expect(agDisp(w.a, "review_request")(mkCmd(w.a, "agent.cost.warn", "agent_settings", w.a, warn, `agent:d:${randomUUID()}`)))
      .resolves.toBeDefined();

    const runId = randomUUID(), cid = randomUUID(), did = randomUUID(), callId = randomUUID();
    const callKey = `agent:review_request:model:${runId}:${did}:0`, ts = new Date(w.clk.now);
    await w.service(async (tx) => {
      await tx.query("INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions) VALUES ($1,$2,'review_request',$3,5)",
        [w.a, runId, ts]);
      await tx.query("INSERT INTO crm_contacts (tenant_id,id,display_name,created_at,updated_at) VALUES ($1,$2,'Kai',$3,$3)",
        [w.a, cid, ts]);
    });
    const insDec = "INSERT INTO agent_decisions (tenant_id,id,run_id,agent_kind,subject_type,subject_id";
    const d1 = " VALUES ($1,$2,$3,'review_request','booking',$4,$5,'skipped','suppressed',$6)";
    await w.runA(`${insDec},contact_id,outcome,reason,created_at)${d1}`, [w.a, did, runId, randomUUID(), cid, ts]);
    for (const [sql, p] of [
      ["UPDATE agent_decisions SET reason='no_address' WHERE tenant_id=$1 AND id=$2", [w.a, did]],
      ["DELETE FROM agent_decisions WHERE tenant_id=$1 AND id=$2", [w.a, did]],
      [`${insDec},outcome,reason,created_at) VALUES ($1,$2,$3,'document_intake','document',$4,'skipped','too_long',$5)`,
        [w.a, randomUUID(), runId, randomUUID(), ts]],
    ] as const) await expect(w.runA(sql, [...p])).rejects.toThrow();
    const ins = "INSERT INTO agent_model_calls (tenant_id,id,call_key";
    const cols = ",agent_kind,lane,model,input_tokens,output_tokens,cost_micros,outcome,created_at)";
    const v1 = " VALUES ($1,$2,$3,$4,$5,'review_request','personal_data','fake-follow-up',10,10,100,'started',$6)";
    await w.runA(`${ins},run_id,subject_id${cols}${v1}`, [w.a, callId, callKey, runId, did, ts]);
    const v2 = " VALUES ($1,$2,$3,'review_request','personal_data','fake-follow-up',1,1,1,'started',$4)";
    await expect(w.runA(`${ins}${cols}${v2}`, [w.a, randomUUID(), callKey, ts])).rejects.toThrow();
    await w.runA("UPDATE agent_model_calls SET outcome='ok',cost_micros=7 WHERE tenant_id=$1 AND id=$2", [w.a, callId]);
    for (const sql of [
      "UPDATE agent_model_calls SET cost_micros=1 WHERE tenant_id=$1 AND id=$2",
      "UPDATE agent_model_calls SET lane='no_personal_data' WHERE tenant_id=$1 AND id=$2",
      "DELETE FROM agent_model_calls WHERE tenant_id=$1 AND id=$2",
    ]) await expect(w.runA(sql, [w.a, callId])).rejects.toThrow();
    expect((await w.runB("SELECT 1 FROM agent_model_calls UNION ALL SELECT 1 FROM agent_decisions")).rows).toHaveLength(0);
  });
});
