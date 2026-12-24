// Browser task steps under the one budget per company (browser-tasks.md BT-9, agents.md G-22).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_LIMITS, Conflict, TenantDenied, ValidationFailed, browserEventInputSchema, companyDailyBudgetMicros, type AgentKind } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { FAKE_MODEL_ID, FAKE_MODEL_PRICES, ModelBillOverrun, browserConfig, createSession, runBrowserJob, setPlanGrant } from "../src/index.js";
import { companySpent, lockCompanyBudget, reserveModelCall } from "../src/agents/cost.js";
import { CALL_COST, DAY, SMALL_STEP, STEP_PRICE, expectErr, holdWork, match, openBrowserEnv, runnerFor, uid, waitForLock } from "./edge-helpers.js";

const BUDGET = companyDailyBudgetMicros("comped"), RESERVE = 100;
const KINDS: readonly AgentKind[] = ["inquiry_followup", "appointment_reminder", "review_request"];
let env: Awaited<ReturnType<typeof openBrowserEnv>>;
type W = Awaited<ReturnType<typeof env.world>>;

const inTenant = (tid: string) => <T>(work: (tx: Transaction) => Promise<T>) => env.database.db.tenant(tid, work);
const total = (tid: string) => inTenant(tid)((tx) => companySpent(tx, tid, env.clk.clock.now()));
const reserveIn = (tx: Transaction, tid: string, costMicros: number, kind: AgentKind = "review_request") => reserveModelCall(tx, tid,
  { callKeyBase: `test:${uid()}`, runId: null, kind, subjectId: uid(), lane: "no_personal_data", model: FAKE_MODEL_ID },
  { inputTokens: 1, outputTokens: 1, costMicros }, env.clk.clock.now);
/** Spend of an agent, to leave a known amount of the budget for the browser. */
const spend = (tid: string, costMicros: number) => env.service((tx) => tx.query(
  "INSERT INTO agent_model_calls (tenant_id,id,call_key,agent_kind,lane,model,cost_micros,outcome,created_at)"
  + " VALUES ($1,$2,$3,'voice_receptionist','personal_data','fake-follow-up',$4,'ok',$5)",
  [tid, uid(), `spend:${uid()}`, costMicros, env.clk.clock.now()]));
const started = async (w: W, opts: Record<string, unknown> = {}) => {
  const id = (await w.requestRun(opts)).result.id; return { id, lease: await w.claim() };
};
const usage = (outputTokens: number) => ({ lane: "personal_data" as const, model: FAKE_MODEL_ID, inputTokens: 0, outputTokens });

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", SMALL_STEP); });
beforeEach(() => { env.overruns.length = 0; });
afterEach(() => env.closeSites());
afterAll(() => env?.close());

describe("one ceiling for agents and browser steps (BT-9, G-22)", () => {
  it("lets concurrent steps and agent calls reserve only what fits together", async () => {
    const w = await env.world({ maxRunsPerDay: 100 }), leases: Awaited<ReturnType<typeof started>>["lease"][] = [];
    await spend(w.tenantId, BUDGET - 5 * RESERVE);
    while (leases.length < 9) leases.push((await started(w)).lease);
    const stepLimits = { maxRequestBytes: SMALL_STEP.stepMaxRequestBytes, maxOutputTokens: SMALL_STEP.stepMaxOutputTokens };
    expect(await w.runner.control(leases[8]!)).toEqual({ stop: null, step: 1, stepLimits });
    const got = await Promise.all(Array.from({ length: 16 }, async (_, i) => i % 2
      ? (await inTenant(w.tenantId)((tx) => reserveIn(tx, w.tenantId, RESERVE, KINDS[(i >> 1) % 3]))).status
      : (await w.runner.control(leases[i / 2]!)).stop ?? "reserved"));
    expect([got.filter((s) => s === "reserved").length, got.filter((s) => s === "company_budget").length]).toEqual([4, 12]);
    expect(await total(w.tenantId)).toBe(BUDGET);
  });

  it("makes a step wait for an agent's open reservation, and an agent for a step's", async () => {
    const w = await env.world(), b = await env.world(), { lease, id } = await started(w);
    await spend(w.tenantId, BUDGET - RESERVE);
    const agent = await holdWork(inTenant(w.tenantId), (tx) => reserveIn(tx, w.tenantId, RESERVE)), step = w.runner.control(lease);
    try {
      await waitForLock(env.database.pool, agent.pid);
      // Another company is not held up, and the waiting step has not locked its run.
      expect((await b.runner.control((await started(b)).lease)).stop).toBeNull();
      await env.service((tx) => tx.query("SELECT 1 FROM browser_runs WHERE id=$1 FOR UPDATE NOWAIT", [id]));
    } finally { agent.release(); }
    await agent.done; expect(await step).toEqual({ stop: "company_budget" });
    await match(w.run(id), { status: "stopped", stopReason: "company_budget", steps: 0, costMicros: 0 });
    await match(w.wallet(), { reserved: 0, balance: 100_000 });
    env.clk.add(DAY); await spend(w.tenantId, BUDGET - RESERVE);
    const next = await started(w); expect((await w.runner.control(next.lease)).stop).toBeNull();
    expect((await inTenant(w.tenantId)((tx) => reserveIn(tx, w.tenantId, 1))).status).toBe("company_budget");
    expect([await total(w.tenantId), await total(b.tenantId)]).toEqual([BUDGET, RESERVE]);
  });

  it("counts a step once at every moment: reserved, settled, unreported or without usage", async () => {
    const w = await env.world(), { lease, id } = await started(w), spent: number[] = [];
    const seen = async () => { spent.push(await total(w.tenantId)); };
    await w.runner.control(lease); await seen();
    await w.runner.appendEvent(lease, w.step); await seen();
    await w.runner.control(lease); await seen();
    await w.runner.appendEvent(lease, { action: "open" }); await seen();
    await w.runner.control(lease); await w.runner.appendEvent(lease, { action: "stop" }); await seen();
    await w.runner.control(lease); await w.runner.finish(lease, { outcome: "read_done" }); await seen();
    expect(spent).toEqual([RESERVE, CALL_COST, CALL_COST + RESERVE, CALL_COST + RESERVE, CALL_COST + 2 * RESERVE, CALL_COST + 3 * RESERVE]);
    await match(w.run(id), { status: "completed", costMicros: CALL_COST + 3 * RESERVE, steps: 2 });
    const lost = await started(w); await w.runner.control(lost.lease);
    env.clk.add(env.config.leaseMs + 1); await w.claim();
    expect([await total(w.tenantId), env.overruns]).toEqual([CALL_COST + 4 * RESERVE, []]);
  });

  it("keeps one step open, charges a report that is sent twice once, and stops a run that skips an admission", async () => {
    const w = await env.world({ maxRunsPerDay: 100 }), { lease, id } = await started(w), report = () => w.runner.appendEvent(lease, w.step);
    await w.runner.control(lease);
    await expectErr(w.runner.control(lease), "Conflict", "step_open");
    expect(await total(w.tenantId)).toBe(RESERVE);
    expect(await Promise.all([report(), report()])).toEqual([{ seq: 1, stop: null }, { seq: 1, stop: null }]);
    await w.runner.control(lease); expect(await report()).toEqual({ seq: 2, stop: null }); // The same page again is a step of its own.
    await match(w.run(id), { status: "running", steps: 2, costMicros: 2 * CALL_COST });
    expect([await total(w.tenantId), env.overruns]).toEqual([2 * CALL_COST, []]);
    expect(await w.runner.appendEvent(lease, { ...w.step, usage: usage(200) })).toEqual({ seq: 3, stop: "runner_error" });
    await match(w.run(id), { status: "stopped", stopReason: "runner_error", steps: 2, costMicros: 2 * CALL_COST + 150 });
    expect([await total(w.tenantId), env.overruns]).toEqual([2 * CALL_COST + 150, [
      { tenantId: w.tenantId, runId: id, error: expect.objectContaining({ reservedMicros: 0, billedMicros: 150 }) }]]);
    await match(w.wallet(), { reserved: 0, balance: 100_000 - 2 * STEP_PRICE });
    // One difference is enough: only the same report is a repeat.
    for (const other of ["action", "url", "screenshotRef", "usage"] as const) {
      const { lease: l } = await started(w), { id: screenshotRef } = await w.runner.putArtifact(l,
        { kind: "screenshot", name: "a.png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
      const changed = { action: "click_link", url: `${w.site.origin}/invoices/2`, screenshotRef,
        usage: { ...w.step.usage, outputTokens: w.step.usage.outputTokens + 1 } };
      await w.runner.control(l); await w.runner.appendEvent(l, w.step);
      expect([other, await w.runner.appendEvent(l, { ...w.step, [other]: changed[other] })]).toEqual([other, { seq: 2, stop: "runner_error" }]);
    }
    const first = await started(w); // A run may not begin with a report either.
    expect((await w.runner.appendEvent(first.lease, { action: "open" })).stop).toBe("runner_error");
    await match(w.run(first.id), { status: "stopped", steps: 0, costMicros: 0 });
  });

  it("settles a step only with its own report, however late a copy of another one comes", async () => {
    const w = await env.world(), { lease, id } = await started(w), report = (step: number, outputTokens: number) =>
      w.runner.appendEvent(lease, { ...w.step, step, usage: usage(outputTokens) }); // 0.75 micros a token.
    await w.runner.control(lease); await report(1, 200); // 150, more than the 100 it reserved.
    expect(await w.runner.control(lease)).toMatchObject({ stop: null, step: 2 });
    expect(await report(1, 200)).toEqual({ seq: 1, stop: null });
    expect(await total(w.tenantId)).toBe(150 + RESERVE); // Step 2 still holds its reservation.
    expect(await report(2, 120)).toEqual({ seq: 2, stop: null });
    expect(await report(1, 200)).toEqual({ seq: 1, stop: null });
    await match(w.run(id), { status: "running", steps: 2, costMicros: 150 + 90 });
    // The same once the lease ended: only the open step's own bill is a late one.
    await w.runner.control(lease); env.clk.add(env.config.leaseMs + 1);
    for (const tokens of [200, 400]) await expect(report(1, tokens)).rejects.toBeInstanceOf(TenantDenied);
    expect([await total(w.tenantId), env.overruns.length]).toEqual([150 + 90 + RESERVE, 1]);
    await expect(report(3, 400)).rejects.toBeInstanceOf(TenantDenied);
    expect([await total(w.tenantId), env.overruns.length]).toEqual([150 + 90 + 300, 2]);
    // A step that nobody admitted counts beside the open one.
    const v = await env.world(), other = await started(v); await v.runner.control(other.lease);
    expect((await v.runner.appendEvent(other.lease, { action: "open", step: 7, usage: usage(200) })).stop).toBe("runner_error");
    await match(v.run(other.id), { status: "stopped", stopReason: "runner_error", steps: 0, costMicros: RESERVE + 150 });
    expect([await total(v.tenantId), env.overruns.length, env.overruns[2]!.error.reservedMicros]).toEqual([RESERVE + 150, 3, 0]);
    // The open step's own bill still comes after it, and once, whatever a second copy says and the model costs by then.
    const priced = (f: number) => v.runnerWith(browserConfig({ stepPrice: STEP_PRICE, allowLoopback: true, ...SMALL_STEP, modelPrices: {
      [FAKE_MODEL_ID]: { inputMicrosPerMillionTokens: 350_000 * f, outputMicrosPerMillionTokens: 750_000 * f } } }));
    for (const [tokens, runner] of [[500, priced(2)], [1_000, v.runner], [2_000, v.runner], [2_000, priced(0.75)]] as const) {
      await expect(runner.appendEvent(other.lease, { action: "open", usage: usage(tokens) })).rejects.toBeInstanceOf(TenantDenied);
      expect([await total(v.tenantId), env.overruns.length]).toEqual([750 + 150, 4]);
    }
    // Any number counts, and a stronger reason stays.
    for (const [step, reason] of [[3_000_000_000, "runner_error"], [-1, "killed"]] as const) {
      const odd = await started(v); await v.runner.control(odd.lease); if (reason === "killed") await v.o.kill({}, uid());
      expect(await v.runner.appendEvent(odd.lease, { action: "open", step, usage: usage(200) })).toEqual({ seq: 2, stop: reason });
      await match(v.run(odd.id), { stopReason: reason, costMicros: RESERVE + 150 });
    }
  });

  it("gives a step one bill, and none to a step that has one or that an earlier claim admitted", async () => {
    const w = await env.world({ maxRunsPerDay: 100 }), { lease } = await started(w);
    const report = (on: typeof lease, step: number, tokens?: number) =>
      w.runner.appendEvent(on, { action: "stop", step, ...(tokens === undefined ? {} : { usage: usage(tokens) }) });
    const late = async (spent: number, on: typeof lease, step: number, tokens: number) => {
      await expect(report(on, step, tokens)).rejects.toBeInstanceOf(TenantDenied); expect(await total(w.tenantId)).toBe(spent);
    };
    for (const step of [1, 2]) { await w.runner.control(lease); await report(lease, step); } // Both keep their reservation.
    expect((await report(lease, 1, 1_000)).stop).toBe("runner_error"); // Another report of step 1: its whole bill.
    let spent = 2 * RESERVE + 750; expect(await total(w.tenantId)).toBe(spent);
    for (const tokens of [1_000, 2_000]) await late(spent, lease, 1, tokens);
    spent += 750 - RESERVE; for (const tokens of [1_000, 2_000]) await late(spent, lease, 2, tokens); // The same amount, but step 2's own.
    expect(env.overruns.map((o) => o.error.reservedMicros)).toEqual([0, RESERVE]);
    // The difference of step 1 is event 2, and no report of step 2.
    const lost = await started(w); await w.runner.control(lost.lease); env.clk.add(env.config.leaseMs + 1);
    spent += 750; await late(spent, lost.lease, 1, 1_000);
    const next = await w.claim(); expect(await report(next, 2, 1_000)).toEqual({ seq: 3, stop: "runner_error" });
    spent += 750; expect(await total(w.tenantId)).toBe(spent);
    // Step 1 kept its reservation under the first claim, so the second one has no report of it, in time or late.
    const open = await started(w); await w.runner.control(open.lease); env.clk.add(env.config.leaseMs + 1);
    const second = await w.claim(); await w.runner.finish(second, { outcome: "read_done" });
    spent += RESERVE; await late(spent, second, 1, 1_000);
    const other = await started(w); await w.runner.control(other.lease); env.clk.add(env.config.leaseMs + 1);
    expect(await report(await w.claim(), 1)).toEqual({ seq: 2, stop: "runner_error" });
    // The same report under a number that nobody admitted is no repeat.
    const last = await started(w); await w.runner.control(last.lease); await report(last.lease, 1);
    expect([await report(last.lease, 1), await report(last.lease, 2)]).toEqual([{ seq: 1, stop: null }, { seq: 2, stop: "runner_error" }]);
  });

  it("bills a report that a runner sends again later to its own step (BT-12 hooks)", async () => {
    const w = await env.world(); await w.requestRun();
    const done = await runBrowserJob({ service: w.runner, browserRoot: "/var/zs-browser", runner: {
      async plan({ hooks }) {
        const admitted = async () => { const a = await hooks.beforeStep(); if (a.stop !== null) throw new Error(a.stop); return a.step; };
        const one = { action: "open" as const, step: await admitted(), usage: usage(40) }; await hooks.recordStep(one);
        const two = await admitted(); expect(await hooks.recordStep(one)).toEqual({ seq: 1, stop: null });
        await hooks.recordStep({ ...one, step: two, usage: usage(80) });
        return { outcome: "read_done", steps: 2, artifacts: 0 };
      },
      async execute(): Promise<never> { throw new Error("unused"); },
    } });
    expect(done?.run).toMatchObject({ status: "completed", steps: 2, costMicros: 30 + 60 });
  });

  it("misses no step that settles while an agent adds up the spend, and forgets it after 24 hours", async () => {
    const w = await env.world(), { lease } = await started(w);
    await spend(w.tenantId, BUDGET - RESERVE - 50); await w.runner.control(lease);
    let settled = false;
    const agent = await inTenant(w.tenantId)((tx) => reserveIn({ query: (async (sql: string, params?: unknown[]) => {
      const out = await tx.query(sql, params);
      if (!settled && sql.includes("browser_run_events")) { settled = true; await w.runner.appendEvent(lease, { action: "open" }); }
      return out;
    }) as Transaction["query"] }, w.tenantId, RESERVE));
    expect([settled, agent.status, await total(w.tenantId)]).toEqual([true, "company_budget", BUDGET - 50]);
    env.clk.add(DAY - 1); expect(await total(w.tenantId)).toBe(BUDGET - 50);
    env.clk.add(1); expect(await total(w.tenantId)).toBe(0);
  });

  it("records and reports a bill above the reservation, also when it comes after the run closed", async () => {
    const w = await env.world(), { lease, id } = await started(w, { maxCostMicros: BUDGET });
    await w.runner.control(lease);
    expect((await w.runner.appendEvent(lease, { action: "open", usage: usage(1_000) })).stop).toBeNull();
    expect([await total(w.tenantId), env.overruns]).toEqual([750, [
      { tenantId: w.tenantId, runId: id, error: expect.objectContaining({ reservedMicros: RESERVE, billedMicros: 750 }) }]]);
    expect(env.overruns[0]!.error).toBeInstanceOf(ModelBillOverrun);
    const late = async (outputTokens: number, spent: number, reports: number, on = lease) => {
      await expect(w.runner.appendEvent(on, { action: "open", url: "not a url", usage: usage(outputTokens) })).rejects.toBeInstanceOf(TenantDenied);
      expect([await total(w.tenantId), env.overruns.length]).toEqual([spent, reports]);
    };
    await w.runner.control(lease); await w.runner.finish(lease, { outcome: "stopped", reason: "runner_error" });
    await late(10, 750 + RESERVE, 1);
    await late(9_000, 750 + RESERVE, 1, { runId: id, token: "x".repeat(72) });
    await late(2_000, 750 + 1_500, 2);
    await late(2_000, 750 + 1_500, 2); // The same report again adds nothing.
    await match(w.run(id), { status: "stopped", stopReason: "runner_error", costMicros: 750 + RESERVE });
    // A bill that was settled in full, and one that comes too long after the lease.
    const full = await started(w, { maxCostMicros: 500 }); await w.runner.control(full.lease);
    expect((await w.runner.appendEvent(full.lease, { action: "open", usage: usage(1_000) })).stop).toBe("cost_cap");
    await late(1_000, 3_000, 3, full.lease);
    const old = await started(w); await w.runner.control(old.lease); await w.runner.finish(old.lease, { outcome: "read_done" });
    env.clk.add(env.config.leaseMs + env.config.stallGraceMs + 1);
    await late(9_000, 3_000 + RESERVE, 3, old.lease);
  });

  it("holds a late bill against the run while it can still be claimed, and settles at what was reserved", async () => {
    const w = await env.world(), { lease, id } = await started(w, { maxCostMicros: 500 });
    await w.runner.control(lease); env.clk.add(env.config.leaseMs + 1);
    await expect(w.runner.appendEvent(lease, { action: "open", usage: usage(1_000) })).rejects.toBeInstanceOf(TenantDenied);
    expect([await total(w.tenantId), env.overruns.length, (await w.run(id))!.costMicros]).toEqual([750, 1, 750]);
    expect(await w.runner.claim()).toBeNull();
    await match(w.run(id), { status: "stopped", stopReason: "cost_cap", costMicros: 750 });
    // A release with other limits: the step in flight keeps the amount it reserved, in time or late.
    const next = w.runnerWith(browserConfig({ stepPrice: STEP_PRICE, modelPrices: FAKE_MODEL_PRICES, allowLoopback: true,
      stepMaxRequestBytes: 32_000, stepMaxOutputTokens: 300 }));
    const live = await started(w); await w.runner.control(live.lease);
    await next.appendEvent(live.lease, { action: "open" });
    expect(await total(w.tenantId)).toBe(750 + RESERVE);
    await w.runner.control(live.lease); await next.finish(live.lease, { outcome: "read_done" });
    await expect(next.appendEvent(live.lease, { action: "open", usage: usage(1_000) })).rejects.toBeInstanceOf(TenantDenied);
    expect([await total(w.tenantId), env.overruns.length]).toEqual([750 + RESERVE + 750, 2]);
  });

  it("refuses the request, the claim and the next step with the stated reason, and shows it", async () => {
    const w = await env.world({ maxCostMicrosPerDay: 1_000 }), queued = (await w.requestRun()).result.id;
    await spend(w.tenantId, BUDGET - RESERVE);
    await match(w.o.getStatus(), { blockedBy: null });
    await spend(w.tenantId, 1); // No room for one step, although not all of the budget is spent.
    await match(w.o.getStatus(), { blockedBy: "company_budget", costTodayMicros: 0 });
    await expectErr(w.requestRun(), "Conflict", "company_budget");
    expect(await w.runner.claim()).toBeNull();
    await match(w.run(queued), { status: "stopped", stopReason: "company_budget", steps: 0 });
    await match(w.wallet(), { reserved: 0, balance: 100_000 });
    env.clk.add(DAY);
    const { lease } = await started(w); await w.runner.control(lease); await w.runner.appendEvent(lease, w.step);
    const agents = await createSession(env.deps(), { tenantId: w.tenantId, actorId: w.owner }).getFollowUpStatus();
    expect(agents.companyBudget).toEqual({ spentMicros: CALL_COST, capMicros: BUDGET, warning: false });
    // Solo's budget is what an agent spends now, so the same run stops before its next step.
    await spend(w.tenantId, companyDailyBudgetMicros("solo") - CALL_COST);
    expect((await w.runner.control(lease)).stop).toBeNull();
    await w.runner.appendEvent(lease, w.step);
    await env.service((tx) => setPlanGrant(tx, { tenantId: w.tenantId, plan: "solo", until: null, note: "test", by: "Operator", now: env.clk.clock.now() }));
    expect((await w.runner.control(lease)).stop).toBe("company_budget");
    await match(w.wallet(), { reserved: 0, balance: 100_000 - 2 * STEP_PRICE });
  });

  it("names the browser's own cap when both refuse", async () => {
    const w = await env.world({ maxCostMicrosPerDay: 0 }), { id } = { id: uid() };
    await spend(w.tenantId, BUDGET);
    await match(w.o.getStatus(), { blockedBy: "cost_cap" });
    await expectErr(w.o.requestRun({ targetId: w.targetId, month: "2026-09" }, id), "Conflict", "cost_cap");
    const run = await env.world({ maxRunsPerDay: 1 }), runs = () => env.one("SELECT count(*)::int AS n FROM browser_runs WHERE tenant_id=$1", [run.tenantId]);
    // A run that cannot pay for one step is refused, so it uses none of the day's runs.
    await expectErr(run.requestRun({ maxCostMicros: RESERVE - 1 }), "Conflict", "cost_cap");
    expect(await runs()).toEqual({ n: 0 });
    await spend(run.tenantId, BUDGET); await expectErr(run.requestRun({ maxCostMicros: RESERVE - 1 }), "Conflict", "cost_cap");
    env.clk.add(DAY); await run.requestRun({ maxCostMicros: RESERVE }); expect(await runs()).toEqual({ n: 1 });
    await expectErr(run.requestRun({ maxCostMicros: RESERVE - 1 }), "Conflict", "daily_cap");
    const day = await env.world({ maxCostMicrosPerDay: 2 * RESERVE - 1 }), { lease } = await started(day);
    await day.runner.control(lease); await day.runner.appendEvent(lease, { action: "open" }); await spend(day.tenantId, BUDGET);
    expect(await day.runner.control(lease)).toEqual({ stop: "cost_cap" });
  });

  it("refuses a finished lease, and a forged one before it takes the lock of a company", async () => {
    const w = await env.world(), { lease, id } = await started(w);
    const lock = await holdWork(env.service, (tx) => lockCompanyBudget(tx, w.tenantId));
    try { await expect(w.runner.control({ runId: id, token: "x".repeat(72) })).rejects.toBeInstanceOf(TenantDenied); } finally { lock.release(); }
    await lock.done; await w.runner.finish(lease, { outcome: "read_done" });
    await expect(w.runner.control(lease)).rejects.toBeInstanceOf(TenantDenied);
  });

  it("sends no request larger than the step reserved for, and charges none it did not send", async () => {
    const w = await env.world(), r = runnerFor(); await w.requestRun();
    expect((await w.runJob(r))?.run).toMatchObject({ status: "stopped", stopReason: "cost_cap", steps: 0, costMicros: 0 });
    expect([r.modelRequests, r.sent, await total(w.tenantId)]).toEqual([[], [], 0]);
    const prices = { ...FAKE_MODEL_PRICES, dear: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 2_000_000 } };
    expect(browserConfig({ stepPrice: 1, modelPrices: prices, ...SMALL_STEP }).stepModelReserveMicros).toBe(257 + 26);
    const odd = (price: object) => ({ modelPrices: { ...prices, odd: { ...prices.dear, ...price } } }), most = 10_000_000;
    const config = (o: object) => browserConfig({ stepPrice: 1, modelPrices: prices, ...SMALL_STEP, ...o });
    const cheap = (outputMicrosPerMillionTokens: number) => ({ stepMaxOutputTokens: most, stepMaxRequestBytes: most - 256,
      modelPrices: { cheap: { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens } } });
    for (const bad of [{ stepMaxRequestBytes: 0 }, { stepMaxOutputTokens: 1.5 }, { modelPrices: {} }, odd({ inputMicrosPerMillionTokens: -1 }),
      odd({ outputMicrosPerMillionTokens: -1 }), { ...cheap(1), stepMaxOutputTokens: most + 1 }, { ...cheap(1), stepMaxRequestBytes: most - 255 }])
      expect(() => config(bad), JSON.stringify(bad)).toThrow(ValidationFailed);
    // An event can report the largest usage of a step that the config allows, and a run's default limit pays for one step.
    expect(config(cheap(50_000)).stepModelReserveMicros).toBe(BROWSER_LIMITS.maxCostMicrosPerRunDefault);
    expect(() => config(cheap(50_001))).toThrow(ValidationFailed);
    browserEventInputSchema.parse({ step: 1, action: "stop", usage: { ...usage(most), inputTokens: most } });
  });

  it("closes each stalled run on its own, so one company's wallet does not hold up another's", async () => {
    const [a, b] = [await env.world(), await env.world()];
    env.clk.add(DAY); await a.runner.closeStalledRuns(); // Runs of the tests before this one.
    const first = await started(a); env.clk.add(1); const second = await started(b); env.clk.add(DAY); // The sweep takes the oldest first.
    const wallet = await holdWork(env.service, (tx) => tx.query("SELECT 1 FROM wallets WHERE tenant_id=$1 FOR UPDATE", [b.tenantId]));
    const sweep = a.runner.closeStalledRuns();
    try {
      await waitForLock(env.database.pool, wallet.pid);
      await match(a.run(first.id), { status: "stopped", stopReason: "stalled" }); await match(a.wallet(), { reserved: 0 });
      expect(await b.runner.closeStalledRuns()).toBe(0); // The first sweep has the other run.
    } finally { wallet.release(); }
    await wallet.done; expect(await sweep).toBe(2);
    await match(b.run(second.id), { status: "stopped", stopReason: "stalled" }); await match(b.wallet(), { reserved: 0 });
  });

  it("does not deadlock with claims, events, closes, grants and agent calls", async () => {
    const w = await env.world({ maxRunsPerDay: 100 }), errors: unknown[] = [];
    const quiet = (p: Promise<unknown>) => p.catch((e) => { if (!(e instanceof TenantDenied || e instanceof Conflict)) errors.push(e); });
    const leases = [(await started(w)).lease, (await started(w)).lease, (await started(w)).lease];
    for (let round = 0; round < 8; round += 1) {
      await w.requestRun();
      await Promise.all(leases.flatMap((l) => [
        quiet(w.runner.control(l).then(() => w.runner.appendEvent(l, w.step)).then(() => w.runner.control(l))), quiet(w.runner.control(l)),
        ...(round ? [quiet(w.runner.appendEvent(l, w.step))] : [])]) // From round 1 on the old lease is over, so this one is late.
        .concat([quiet(w.runner.claim()), quiet(w.runner.closeStalledRuns()), quiet(w.o.getStatus()),
          ...KINDS.map((k) => quiet(inTenant(w.tenantId)((tx) => reserveIn(tx, w.tenantId, 10, k)))),
          quiet(env.service((tx) => setPlanGrant(tx, { tenantId: w.tenantId, plan: round % 2 ? "pro" : "studio", until: null,
            note: "test", by: "Operator", now: env.clk.clock.now() }))),
          quiet(w.runner.finish(leases[round % 3]!, { outcome: "stopped", reason: "runner_error" }))]));
      // Now a claim takes over a run whose old runner still asks.
      leases[round % 3] = (await started(w)).lease; env.clk.add(env.config.leaseMs + 1);
    }
    expect(errors).toEqual([]);
  });
});
