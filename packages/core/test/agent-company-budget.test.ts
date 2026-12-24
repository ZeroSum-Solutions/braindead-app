// One model budget per company (agents.md G-22): every kind, retry and failure against one ceiling.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_STOP_REASONS, companyDailyBudgetMicros, followUpStopReasonSchema, type AgentKind, type HubPlan } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import {
  FAKE_MODEL_ID, FAKE_MODEL_PRICES, VENDOR_MODEL_PRICES, createCerebrasModel, createFakeFollowUpModel as fm, createFakeTextModel,
  createFollowUpAgent, createFollowUpModel, createHangingFollowUpModel, createTemplatedAgents, mapError, priceUsage, setPlanGrant, worstCase, type FollowUpModel, type TextModelResult,
} from "../src/index.js";
import { ModelBillOverrun, companySpent, executeReservedCall, reserveModelCall } from "../src/agents/cost.js";
import { DAY, HOUR, eq, expectErr, holdLock, match, openFollowUpWorld, rejection, uid, waitForLock } from "./edge-helpers.js";

const BUDGET = companyDailyBudgetMicros("comped");
const REM = "appointment_reminder", REV = "review_request", FU = "inquiry_followup", VOICE = "voice_receptionist";
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2::uuid::text, 0))";
let w: Awaited<ReturnType<typeof openFollowUpWorld>>;

const reserveIn = (tx: Transaction, tid: string, kind: AgentKind, costMicros: number, subjectId: string = uid()) => reserveModelCall(tx, tid, {
  callKeyBase: `test:${kind}:${subjectId}`, runId: null, kind, subjectId, lane: "no_personal_data", model: FAKE_MODEL_ID,
}, { inputTokens: 1, outputTokens: 1, costMicros }, () => w.clk.clock.now());
const reserve = (tid: string, kind: AgentKind, costMicros: number, subjectId?: string) =>
  w.database.db.tenant(tid, (tx) => reserveIn(tx, tid, kind, costMicros, subjectId));
/** Spend made by some other kind, to leave a known amount of the budget. */
const spend = (tid: string, costMicros: number, kind: AgentKind = VOICE) => w.exec(
  "INSERT INTO agent_model_calls (tenant_id,id,call_key,agent_kind,lane,model,cost_micros,outcome,created_at)"
  + " VALUES ($1,$2,$3,$4,'personal_data','fake-follow-up',$5,'ok',$6)", [tid, uid(), `spend:${uid()}`, kind, costMicros, w.clk.clock.now()]);
const kindCap = (tid: string, kind: AgentKind, cap: number, enabled = false) => w.exec(
  "INSERT INTO agent_settings (tenant_id,agent_kind,config,enabled,max_cost_micros_per_day,quiet_start_minute,quiet_end_minute,updated_at)"
  + " VALUES ($1,$2,'{}',$4,$3,0,0,$5) ON CONFLICT (tenant_id,agent_kind) DO UPDATE SET max_cost_micros_per_day=$3, enabled=$4",
  [tid, kind, cap, enabled, w.clk.clock.now()]);
const total = async (tid = w.a) => w.database.db.tenant(tid, (tx) => companySpent(tx, tid, w.clk.clock.now()));
const grantIn = (tx: Transaction, plan: HubPlan, until: Date | null = null) => setPlanGrant(tx,
  { tenantId: w.a, plan, until, note: "test", by: "Operator", now: w.clk.clock.now() });
const callCount = () => w.cnt("agent_model_calls", "tenant_id=$1", [w.a]);
/** Runs `work` in one open transaction until `during` has seen another transaction wait on it. */
async function whileOpen<T>(tenant: boolean, work: (tx: Transaction) => Promise<T>, during: () => Promise<unknown>): Promise<T> {
  let release!: () => void, ready!: (pid: number) => void;
  const held = new Promise<void>((r) => { release = r; }), pid = new Promise<number>((r) => { ready = r; });
  const body = async (tx: Transaction) => {
    const out = await work(tx);
    ready((await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
    await held; return out;
  };
  const open = tenant ? w.database.db.tenant(w.a, body) : w.service(body);
  open.catch(() => ready(0));
  const holder = await pid;
  try { const seen = during(); await waitForLock(w.database.pool, holder); await seen; } finally { release(); }
  return open;
}
const worst = async () => {
  const m = fm(); await w.sch(m, 1);
  return worstCase(FAKE_MODEL_PRICES, m, m.request(m.prompts[0]!)).costMicros;
};
const withUsage = (usage: TextModelResult["usage"], before: () => Promise<unknown> = async () => undefined): FollowUpModel => {
  const base = fm();
  return { ...base, draft: async (p, s) => { await before(); return { ...(await base.draft(p, s)), usage }; } };
};
const reporting = (model: FollowUpModel, errors: unknown[]) => createFollowUpAgent(w.deps(),
  { model, maxCandidatesPerRun: 1, report: (e) => { errors.push(e.error); } });
const suggest = (kind: typeof REM | typeof REV, asked: unknown[] = [], key: string = uid()) =>
  createTemplatedAgents(w.deps(), { maxCandidatesPerRun: 1, suggestion: { model: createFakeTextModel("no_personal_data",
    (r) => { asked.push(r.input); return { subject: "Hello", body: "Hi {customer_first_name}, from {business_name}." }; }) } })
    .suggest({ tenantId: w.a, actorId: w.owner }, kind, { channel: "email" }, key);

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z"); });
afterAll(() => w?.close());
beforeEach(async () => {
  await w.database.pool.query("DELETE FROM tenant_plans"); await w.nextEpoch({ maxCostMicrosPerDay: 10_000_000 });
  await w.exec("DELETE FROM agent_settings WHERE agent_kind <> $1 OR tenant_id <> $2", [FU, w.a]);
});

describe("one ceiling for every kind (G-22)", () => {
  it("lets concurrent kinds reserve only what fits together", async () => {
    const kinds = [FU, REM, REV, VOICE] as const, each = 400_000, fits = Math.floor(BUDGET / each);
    for (const k of kinds) await kindCap(w.a, k, BUDGET);
    const got = await Promise.all(Array.from({ length: 16 }, (_, i) => reserve(w.a, kinds[i % 4]!, each)));
    expect(got.filter((r) => r.status === "reserved")).toHaveLength(fits);
    expect(got.filter((r) => r.status === "company_budget")).toHaveLength(16 - fits);
    expect(await total()).toBe(fits * each);
    expect(await reserve(w.a, REM, BUDGET - fits * each)).toMatchObject({ status: "reserved" });
    expect([await total(), await reserve(w.a, REV, 1)]).toEqual([BUDGET, { status: "company_budget", spent: BUDGET, capMicros: BUDGET }]);
  });

  it("makes a second kind wait for the first one's open reservation, and leaves other companies alone", async () => {
    await kindCap(w.a, FU, BUDGET); await kindCap(w.a, REM, BUDGET);
    let second!: ReturnType<typeof reserve>;
    const first = await whileOpen(true, (tx) => reserveIn(tx, w.a, FU, BUDGET), async () => {
      second = reserve(w.a, REM, 1);
      expect(await reserve(w.b, REM, 1_000_000)).toMatchObject({ status: "reserved" });
    });
    expect([first.status, (await second).status]).toEqual(["reserved", "company_budget"]);
    expect([await total(), await total(w.b)]).toEqual([BUDGET, 1_000_000]);
    expect(await w.database.db.tenant(w.b, (tx) => companySpent(tx, w.a, w.clk.clock.now()))).toBe(0);
  });

  it("counts retries and failed calls at their worst case until they leave the window", async () => {
    await kindCap(w.a, REM, BUDGET);
    const subject = uid(), each = 1_200_000;
    for (const outcome of ["error", "invalid"]) {
      const r = await reserve(w.a, REM, each, subject);
      expect(r).toMatchObject({ status: "reserved" });
      await w.runA("UPDATE agent_model_calls SET outcome=$3 WHERE tenant_id=$1 AND call_key=$2",
        [w.a, (r as { callKey: string }).callKey, outcome]);
    }
    expect(await reserve(w.a, REM, each, subject)).toEqual({ status: "cost_cap", spent: 2 * each, capMicros: BUDGET });
    expect(await reserve(w.a, REV, 700_000)).toEqual({ status: "company_budget", spent: 2 * each, capMicros: BUDGET });
    w.clk.add(DAY - 1); expect((await reserve(w.a, REV, 700_000)).status).toBe("company_budget");
    w.clk.add(1); expect((await reserve(w.a, REV, 700_000)).status).toBe("reserved");
  });

  it("reads the plan at every reservation, also when a downgrade commits while it waits", async () => {
    await w.service((tx) => grantIn(tx, "pro"));
    expect((await reserve(w.a, REM, 900_000)).status).toBe("reserved");
    let waiting!: ReturnType<typeof reserve>;
    await whileOpen(false, (tx) => grantIn(tx, "solo"), async () => { waiting = reserve(w.a, REV, 200_000); });
    expect(await waiting).toEqual({ status: "company_budget", spent: 900_000, capMicros: 1_000_000 });
    expect((await reserve(w.a, REV, 100_000)).status).toBe("reserved");
    await w.service((tx) => grantIn(tx, "pro"));
    expect((await reserve(w.a, REV, 200_000)).status).toBe("reserved");
  });

  it("reads the clock after its locks, so a wait cannot decide on a grant that has ended", async () => {
    await kindCap(w.a, REM, BUDGET);
    await w.service((tx) => grantIn(tx, "solo", new Date(w.clk.now + HOUR)));
    const lock = await holdLock(w.service, LOCK, ["model-budget", w.a]), waiting = reserve(w.a, REM, 2_000_000);
    try { await waitForLock(w.database.pool, lock.pid); w.clk.add(HOUR); } finally { lock.release(); }
    await lock.done; expect((await waiting).status).toBe("reserved");
  });

  it("names the kind's own cap when both refuse", async () => {
    await kindCap(w.a, REM, 100); await spend(w.a, BUDGET);
    expect([(await reserve(w.a, REM, 101)).status, (await reserve(w.a, REV, 1)).status]).toEqual(["cost_cap", "company_budget"]);
  });

  it("takes its locks in one order: plan, budget, tenant stop, settings row, run row", async () => {
    const runId = uid(), settings = "SELECT 1 AS free FROM agent_settings WHERE tenant_id=$1 AND agent_kind='inquiry_followup' FOR UPDATE";
    await w.exec("INSERT INTO agent_runs (tenant_id,id,started_at,max_decisions) VALUES ($1,$2,$3,1)", [w.a, runId, w.clk.clock.now()]);
    const free = {
      budget: ["SELECT nullif(pg_try_advisory_xact_lock(hashtextextended('model-budget:' || $1::uuid::text, 0)), false)::int AS free", [w.a]],
      stop: ["SELECT nullif(pg_try_advisory_xact_lock(hashtextextended('agent-tenant-stop:' || $1::uuid::text, 0)), false)::int AS free", [w.a]],
      settings: [`${settings} NOWAIT`, [w.a]],
      run: ["SELECT 1 AS free FROM agent_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE NOWAIT", [w.a, runId]],
    } as const;
    for (const [sql, params, later] of [
      [LOCK, ["plan", w.a], ["budget", "stop", "settings", "run"]], [LOCK, ["model-budget", w.a], ["stop", "settings", "run"]],
      [LOCK, ["agent-tenant-stop", w.a], ["settings", "run"]], [settings, [w.a], ["run"]],
    ] as const) {
      const lock = await holdLock(w.service, sql, [...params]), subjectId = uid();
      const waiting = w.database.db.tenant(w.a, (tx) => reserveModelCall(tx, w.a, { callKeyBase: `test:order:${subjectId}`, runId,
        kind: FU, subjectId, lane: "personal_data", model: FAKE_MODEL_ID }, { inputTokens: 1, outputTokens: 1, costMicros: 1 }, w.clk.clock.now));
      try {
        await waitForLock(w.database.pool, lock.pid);
        for (const name of later) await eq(w.one(free[name][0], [...free[name][1]]), { free: 1 });
      } finally { lock.release(); }
      await lock.done; expect((await waiting).status).toBe("reserved");
    }
  });

  it.each(["model-budget", "agent-tenant-stop"])("takes the %s lock before a suggestion writes its settings row", async (name) => {
    const lock = await holdLock(w.service, LOCK, [name, w.a]), pending = suggest(REM);
    try {
      await waitForLock(w.database.pool, lock.pid);
      await kindCap(w.a, REM, 1_000_000); // The same settings row: this would wait here if the suggestion had already written it.
    } finally { lock.release(); }
    await lock.done; await match(pending, { agentKind: REM });
    await w.exec("DELETE FROM agent_settings WHERE tenant_id=$1 AND agent_kind <> $2", [w.a, FU]);
    await w.dueInquiries(1);
    const [run, ...rest] = await Promise.all([w.sch(fm(), 1), suggest(REM), suggest(REV), suggest(REM), suggest(REV)]);
    expect([run.drafted, ...rest.map((s) => s.agentKind)]).toEqual([1, REM, REV, REM, REV]);
  });
});

describe("runs, suggestions and status at the ceiling (G-22)", () => {
  it("stops a run before the call it cannot afford", async () => {
    await w.dueInquiries(3);
    const need = await worst();
    await spend(w.a, BUDGET - 2 * need - 10 - await total());
    await match(w.sch(fm(() => { throw new Error("provider down"); }), 1), { status: "completed", skipped: 1, stopReason: null });
    await match(w.sch(createHangingFollowUpModel(), 1, 40), { status: "completed", skipped: 1, stopReason: null });
    expect(await total()).toBe(BUDGET - 10);
    const idle = fm(), before = await callCount(), run = await w.sch(idle, 2);
    expect(run).toMatchObject({ status: "stopped", stopReason: "company_budget", considered: 0, drafted: 0 });
    expect([idle.prompts.length, await callCount()]).toEqual([0, before]);
    await match(w.o().getFollowUpStatus(), { canDraft: true, blockedBy: null,
      companyBudget: { spentMicros: BUDGET - 10, capMicros: BUDGET, warning: true } });
  });

  it("records a refused run and blocks only the kinds that call a model at run time", async () => {
    // No inquiry is due, so only the start check can stop this run.
    await spend(w.a, BUDGET);
    const idle = fm(), run = await w.sch(idle);
    expect(run).toMatchObject({ status: "stopped", stopReason: "company_budget", considered: 0 });
    await eq(w.one("SELECT status, stop_reason FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, run.id]),
      { status: "stopped", stop_reason: "company_budget" });
    expect(idle.prompts).toHaveLength(0);
    await kindCap(w.a, REM, 1_000_000, true);
    const companyBudget = { spentMicros: BUDGET, capMicros: BUDGET, warning: true }, o = w.o();
    await match(o.getFollowUpStatus(), { canDraft: false, blockedBy: "company_budget", costSpentMicros: 0, costWarning: false, companyBudget });
    await match(o.getAgentKindStatus(FU), { canRun: false, blockedBy: "company_budget", companyBudget });
    await match(o.getAgentKindStatus(REM), { canRun: true, blockedBy: null, costSpentMicros: 0, companyBudget });
    await match(w.ob().getFollowUpStatus(), { companyBudget: { spentMicros: 0, capMicros: BUDGET, warning: false } });
    // With both limits reached, the kind's own cap is the reason everywhere.
    await kindCap(w.a, FU, 0, true);
    await match(o.getFollowUpStatus(), { blockedBy: "cost_cap", companyBudget });
    expect(await w.sch(idle)).toMatchObject({ status: "stopped", stopReason: "cost_cap" });
    const asked: unknown[] = [], before = await callCount(), refused = await rejection(suggest(REM, asked));
    expect(mapError(refused)).toMatchObject({ status: 409, body: { error: { details: { reason: "company_budget" } } } });
    expect([asked.length, await callCount()]).toEqual([0, before]);
    const key = uid(); w.clk.add(DAY); await match(suggest(REM, asked, key), { agentKind: REM });
    // Its key is spent for good, so a retry is told that and not to try again later.
    await spend(w.a, BUDGET); await expectErr(suggest(REM, asked, key), "Conflict", "suggestion_used");
    expect(asked).toHaveLength(1);
  });

  it("asks for no suggestion while the company's agents are stopped (G-28)", async () => {
    const asked: unknown[] = [], key = uid(), before = await callCount();
    await match(suggest(REM, asked, key), { agentKind: REM });
    const { revision } = (await w.o().stopAgents({}, uid())).result;
    await expectErr(suggest(REM, asked), "Conflict", "agents_stopped"); await expectErr(suggest(REM, asked, key), "Conflict", "suggestion_used");
    expect((await reserve(w.a, REV, 1)).status).toBe("agents_stopped"); expect((await reserve(w.b, REV, 1)).status).toBe("reserved");
    expect([asked.length, await callCount()]).toEqual([1, before + 1]);
    await w.o().resumeAgents({ expectedRevision: revision }, uid()); await match(suggest(REM, asked), { agentKind: REM });
  });

  it("keeps the worst case when the usage is unknown, and records a bill above it in full", async () => {
    await w.dueInquiries(3);
    const need = await worst(), base = await total(), errors: unknown[] = [];
    await match(reporting(withUsage({ inputTokens: -1, outputTokens: 5 }), errors).runScheduled(w.a, uid()), { skipped: 1 });
    expect([await total(), errors]).toEqual([base + need, []]);
    const usage = { inputTokens: 1_000, outputTokens: 4_000_000 }, bill = 3_000_350;
    await match(reporting(withUsage(usage), errors).runScheduled(w.a, uid()), { drafted: 1 });
    expect(await total()).toBe(base + need + bill);
    expect(errors).toEqual([expect.objectContaining({ billedMicros: bill, model: FAKE_MODEL_ID })]);
    expect(errors[0]).toBeInstanceOf(ModelBillOverrun);
    expect(await reserve(w.a, REV, 1)).toEqual({ status: "company_budget", spent: base + need + bill, capMicros: BUDGET });
  });

  it("settles at the bill when the answer's text is unusable, and warns when that bill passes 80% of the kind's cap", async () => {
    await w.dueInquiries(1);
    const errors: unknown[] = [], base = await total(), usage = { prompt_tokens: 1_000, completion_tokens: 12_000_000 };
    const model = createFollowUpModel(createCerebrasModel({ apiKey: "k",
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ id: "req-1", choices: [], usage }) }) }));
    const billedMicros = priceUsage(VENDOR_MODEL_PRICES, model.model, { inputTokens: 1_000, outputTokens: 12_000_000 });
    const warnings = () => w.cnt("outbox", "tenant_id=$1 AND event_type='agent.cost_warning'", [w.a]), before = await warnings();
    const run = await createFollowUpAgent(w.deps(), { model, modelPrices: VENDOR_MODEL_PRICES, maxCandidatesPerRun: 1,
      report: (e) => { errors.push(e.error); } }).runScheduled(w.a, uid());
    expect(run).toMatchObject({ status: "completed", drafted: 0, skipped: 1 });
    await eq(w.one("SELECT outcome, cost_micros::int AS cost, provider_request_id AS id FROM agent_model_calls WHERE run_id=$1", [run.id]),
      { outcome: "invalid", cost: billedMicros, id: "req-1" });
    expect([await total(), errors, await warnings()]).toEqual([base + billedMicros, [expect.objectContaining({ billedMicros })], before + 1]);
  });

  it("warns by what is stored when the bills of two open calls pass 80% of the kind's cap only together", async () => {
    const warned = async (kind: AgentKind, bills: readonly [reserved: number, outputTokens: number][]) => {
      const open = []; let warnings = 0;
      await kindCap(w.a, kind, 1_000_000);
      for (const [costMicros, outputTokens] of bills) {
        const reserved = await reserve(w.a, kind, costMicros); if (reserved.status !== "reserved") throw new Error(reserved.status);
        open.push({ reserved, usage: { inputTokens: 0, outputTokens } });
      }
      for (const { reserved, usage } of open) await executeReservedCall({
        read: (work) => w.database.db.tenant(w.a, work), tenantId: w.a, runId: null, prices: FAKE_MODEL_PRICES, model: FAKE_MODEL_ID, reserved,
        onOverrun: () => undefined, warn: async () => { warnings += 1; }, now: () => w.clk.clock.now(),
        timeoutMs: 1_000, timeoutError: () => new Error("late"), invoke: async () => ({ model: FAKE_MODEL_ID, output: "x", usage }), validate: String,
      });
      return warnings;
    };
    expect(await warned(VOICE, [[300, 600_000], [300, 600_000]])).toBe(1); // 450,000 each: the second one passes the line.
    expect(await warned(REV, [[500_000, 0], [200_000, 400_000]])).toBe(0); // 300,000 in all once the large reservation settled at nothing.
  });

  it("counts a bill above the worst case even when the run was closed meanwhile", async () => {
    await w.dueInquiries(1);
    const errors: unknown[] = [], usage = { inputTokens: 1_000, outputTokens: 2_000_000 };
    const close = () => w.exec("UPDATE agent_runs SET status='stopped', stop_reason='stalled', finished_at=$2 WHERE tenant_id=$1 AND status='running'",
      [w.a, w.clk.clock.now()]);
    const run = await reporting(withUsage(usage, close), errors).runScheduled(w.a, uid());
    expect(run).toMatchObject({ status: "stopped", stopReason: "stalled", drafted: 0 });
    expect([await total(), errors.length]).toEqual([1_500_350, 1]);
    await eq(w.one("SELECT cost_micros::int AS cost FROM agent_runs WHERE tenant_id=$1 AND id=$2", [w.a, run.id]), { cost: 0 });
  });

  it("counts and reports a bill above the worst case even when its worker had lost the run (G-29)", async () => {
    await w.dueInquiries(1);
    const errors: unknown[] = [], usage = { inputTokens: 1_000, outputTokens: 2_000_000 }, bill = 1_500_350;
    const run = await reporting(withUsage(usage, async () => { w.clk.add(HOUR); }), errors).runScheduled(w.a, uid());
    expect(run).toMatchObject({ status: "running", considered: 0 });
    expect([await total(), errors]).toEqual([bill, [expect.objectContaining({ billedMicros: bill })]]);
    await eq(w.rows("SELECT outcome, cost_micros::int AS cost FROM agent_model_calls WHERE run_id=$1", [run.id]), [{ outcome: "ok", cost: bill }]);
  });

  it("warns at 80% and stores every stop reason of the contract", async () => {
    const figures = async () => (await w.o().getFollowUpStatus()).companyBudget;
    await spend(w.a, BUDGET * 0.8 - 1); expect((await figures())!.warning).toBe(false);
    await spend(w.a, 1); expect(await figures()).toEqual({ spentMicros: BUDGET * 0.8, capMicros: BUDGET, warning: true });
    for (const [name, reasons] of [["agent_runs_stop_reason", followUpStopReasonSchema.options],
      ["browser_runs_stop_reason", BROWSER_STOP_REASONS]] as const) {
      const { def } = await w.one<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname=$1", [name]);
      const stored = [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
      expect(stored).toEqual(expect.arrayContaining([...reasons]));
    }
  });
});
