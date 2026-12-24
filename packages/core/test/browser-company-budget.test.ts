// Browser task steps under the one budget per company (browser-tasks.md BT-9, agents.md G-22).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TenantDenied, companyDailyBudgetMicros, type AgentKind } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { FAKE_MODEL_ID, FAKE_MODEL_PRICES, ModelBillOverrun, browserConfig, createSession, setPlanGrant } from "../src/index.js";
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
    const w = await env.world();
    await spend(w.tenantId, BUDGET - 5 * RESERVE);
    const { lease } = await started(w), other = await started(w);
    // Two steps come first, so a refused step meets a run that still works and does not close it.
    const stepLimits = { maxRequestBytes: SMALL_STEP.stepMaxRequestBytes, maxOutputTokens: SMALL_STEP.stepMaxOutputTokens };
    expect([await w.runner.control(lease), await w.runner.control(other.lease)]).toEqual([{ stop: null, stepLimits }, { stop: null, stepLimits }]);
    const got = await Promise.all(Array.from({ length: 16 }, async (_, i) => i % 2
      ? (await inTenant(w.tenantId)((tx) => reserveIn(tx, w.tenantId, RESERVE, KINDS[(i >> 1) % 3]))).status
      : (await w.runner.control(i % 4 ? lease : other.lease)).stop ?? "reserved"));
    expect([got.filter((s) => s === "reserved").length, got.filter((s) => s === "company_budget").length]).toEqual([3, 13]);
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
    await w.runner.control(lease); await w.runner.control(lease); await seen();
    await w.runner.appendEvent(lease, { action: "open" }); await seen();
    await w.runner.appendEvent(lease, { action: "stop" }); await w.runner.appendEvent(lease, { action: "stop" }); await seen();
    await w.runner.control(lease); await w.runner.finish(lease, { outcome: "read_done" }); await seen();
    expect(spent).toEqual([RESERVE, CALL_COST, CALL_COST + 2 * RESERVE, CALL_COST + 2 * RESERVE, CALL_COST + 2 * RESERVE, CALL_COST + 3 * RESERVE]);
    await match(w.run(id), { status: "completed", costMicros: CALL_COST + 3 * RESERVE, steps: 2 });
    const lost = await started(w); await w.runner.control(lost.lease);
    env.clk.add(env.config.leaseMs + 1); await w.claim();
    expect([await total(w.tenantId), env.overruns]).toEqual([CALL_COST + 4 * RESERVE, []]);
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
    const live = await started(w); await w.runner.control(live.lease); await w.runner.control(live.lease);
    await next.appendEvent(live.lease, { action: "open" });
    expect(await total(w.tenantId)).toBe(750 + 2 * RESERVE);
    await next.finish(live.lease, { outcome: "read_done" });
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
    const day = await env.world({ maxCostMicrosPerDay: 2 * RESERVE - 1 }), { lease } = await started(day);
    await day.runner.control(lease); await spend(day.tenantId, BUDGET);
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
    for (const bad of [{ stepMaxRequestBytes: 0 }, { stepMaxOutputTokens: 1.5 }, { modelPrices: {} }])
      expect(() => browserConfig({ stepPrice: 1, modelPrices: prices, ...SMALL_STEP, ...bad })).toThrow();
  });

  it("does not deadlock with claims, events, closes, grants and agent calls", async () => {
    const w = await env.world({ maxRunsPerDay: 100 }), errors: unknown[] = [];
    const quiet = (p: Promise<unknown>) => p.catch((e) => { if (!(e instanceof TenantDenied)) errors.push(e); });
    const leases = [(await started(w)).lease, (await started(w)).lease, (await started(w)).lease];
    for (let round = 0; round < 8; round += 1) {
      await w.requestRun();
      await Promise.all(leases.flatMap((l) => [quiet(w.runner.control(l)), quiet(w.runner.appendEvent(l, w.step)), quiet(w.runner.control(l))])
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
