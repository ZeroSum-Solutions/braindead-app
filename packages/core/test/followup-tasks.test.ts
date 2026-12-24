// The follow-up agent's runs as durable tasks (agents.md G-29): recovery after a dead worker, one worker per run, the stops.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TenantDenied } from "@zs/contracts";
import {
  createFakeFollowUpModel as fm, createFollowUpAgent, createSeatSession, followUpRunId, openTaskSteps, scheduledRunKey, seatActorId,
  setGlobalAgentSwitch, stalledRuns, type TaskStep,
} from "../src/index.js";
import { HOUR, eq, expectErr, holdLock, match, openFollowUpWorld, uid, waitForLock } from "./edge-helpers.js";

const MIN = 60_000, TYPE = "inquiry_followup_run", text = { subject: "Hello", body: "We have parking." };
/** The contract's lease: a minute plus twice the longest the model calls may take. */
const LEASE = MIN + 2 * 50 * 5_000;
let w: Awaited<ReturnType<typeof openFollowUpWorld>>;
type Db = typeof w.database.db;
const tasks = (runId: string) => w.rows<Record<string, unknown>>("SELECT * FROM agent_tasks WHERE tenant_id=$1 AND input->>'runId'=$2", [w.a, runId]);
const task = async (runId: string) => { const all = await tasks(runId); expect(all).toHaveLength(1); return all[0]!; };
const steps = async (runId: string): Promise<TaskStep[]> => {
  const ids = (await tasks(runId)).map((t) => t.id);
  return (await w.service((tx) => openTaskSteps(tx, w.clk.clock.now(), { types: [TYPE] }))).filter((s) => ids.includes(s.taskId));
};
const idOf = (slot: string) => followUpRunId(w.a, scheduledRunKey(slot));
const run = (id: string) => w.o().getFollowUpRun(id);
const agentOn = (tenant: Db["tenant"], model = fm(), reports: unknown[] = []) =>
  createFollowUpAgent({ ...w.deps(), db: { ...w.database.db, tenant } }, { model, maxCandidatesPerRun: 50, report: (e) => reports.push(e) });
/** An agent whose process ends at its n-th model call: from then on nothing it does reaches the database. */
const mortal = (n: number) => {
  let asked = 0;
  const model = fm(() => { asked += 1; return text; });
  return agentOn((t, fn, o) => (asked >= n ? Promise.reject(new Error("worker died")) : w.database.db.tenant(t, fn, o)), model);
};
/** An agent whose n-th statement of this kind fails; `then` runs once that transaction is rolled back. */
const flaky = (sql: RegExp, n = 1, then: () => Promise<unknown> = async () => undefined) => {
  let seen = 0;
  return agentOn((t, fn, o) => w.database.db.tenant(t, (tx) => fn(new Proxy(tx, { get: (at, key) => (key !== "query" ? Reflect.get(at, key)
    : async (q: string, args: never) => {
      if (sql.test(q) && (seen += 1) === n) throw new Error("connection reset");
      return at.query(q, args);
    }) })), o).catch(async (error: Error) => { if (error.message === "connection reset") await then(); throw error; }));
};
/** A model that waits at its first call until `answer`. */
const held = (say = () => text) => {
  let answer!: () => void, begun!: () => void;
  const gate = new Promise<void>((r) => { answer = r; }), busy = new Promise<void>((r) => { begun = r; });
  return { answer, busy, model: fm(async () => { begun(); await gate; return say(); }) };
};
const calls = (runId: string) => w.rows<{ outcome: string; first: boolean; cost: number }>(`SELECT outcome, call_key LIKE '%:0' AS first,
  cost_micros::int AS cost FROM agent_model_calls WHERE tenant_id=$1 AND run_id=$2 ORDER BY call_key`, [w.a, runId]);
const died = async (n = 2) => {
  const slot = uid(), runId = idOf(slot);
  await expect(mortal(n).runScheduled(w.a, slot)).rejects.toThrow("worker died");
  await match(task(runId), { status: "claimed", attempts: 1 }); return { slot, runId };
};
const stop = () => w.st().stopAgents({}, uid());
const resume = async () => w.o().resumeAgents({ expectedRevision: (await w.o().getAgentStop()).revision }, uid());
const globalSwitch = (killed: boolean) => w.service((tx) => setGlobalAgentSwitch(tx, { killed, now: w.clk.clock.now() }));
const readOnly = (on: boolean) => w.exec(`INSERT INTO tenant_plans (tenant_id,plan,plan_interval,status,read_only_after,created_at,updated_at)
  VALUES ($1,'studio','month',$2,$3,$4,$4) ON CONFLICT (tenant_id) DO UPDATE SET status=$2, read_only_after=$3`,
[w.a, on ? "canceled" : "active", on ? w.clk.clock.now() : null, w.clk.clock.now()]);

beforeAll(async () => { w = await openFollowUpWorld("2026-10-20T12:00:00.000Z"); });
afterAll(() => w?.close());
beforeEach(async () => { await w.nextEpoch(); });

describe("follow-up runs as tasks (G-29)", () => {
  it("records a scheduled run and a member's run as one finished task each, however often they are asked", async () => {
    await w.dueInquiries(2);
    const slot = uid(), agent = w.agent(fm()), first = await agent.runScheduled(w.a, slot);
    const done = { status: "done", attempts: 1, requested_by: seatActorId(w.a, "assistant"), last_failure: null };
    await match(task(first.id), { ...done, on_behalf_of: null, result: { status: "completed", drafted: 2, skipped: 0, stopReason: null } });
    expect(await agent.runScheduled(w.a, slot)).toEqual(first); await match(task(first.id), done);
    const mine = await agent.runForMember({ tenantId: w.a, actorId: w.owner }, {}, "one-key");
    await match(task(mine.id), { ...done, on_behalf_of: w.owner, result: { status: "completed", drafted: 0 } });
    await eq(steps(first.id), []);
  });

  it("makes no task for a run that a switch closes at its start or the plan refuses", async () => {
    await w.dueInquiries(1); await w.st().killFollowUp({}, uid());
    const slot = uid(); await match(w.agent(fm()).runScheduled(w.a, slot), { status: "stopped", stopReason: "tenant_killed" });
    await eq(tasks(idOf(slot)), []); await readOnly(true);
    try {
      const next = uid(); await expectErr(w.agent(fm()).runScheduled(w.a, next), "Conflict", "plan_read_only"); await eq(tasks(idOf(next)), []);
    } finally { await readOnly(false); }
  });

  it("continues the run of a dead worker where it stopped, once its lease has ended, and drafts nothing twice", async () => {
    await w.dueInquiries(3);
    const { slot, runId } = await died(), model = fm(), agent = w.agent(model);
    // Until the lease ends nobody else takes the run, and a caller with the same key gets it as it stands.
    w.clk.add(LEASE - 1); await eq(steps(runId), []);
    await match(agent.runScheduled(w.a, slot), { id: runId, status: "running" }); expect(model.prompts).toHaveLength(0);
    w.clk.add(1); const [step] = await steps(runId);
    expect(step).toMatchObject({ step: "expire", attempt: 1 });
    const both = await Promise.all([agent.takeStep(step!), agent.takeStep(step!)]), found = both.filter(Boolean);
    // The call it had out when it died may be billed and is not made twice: that inquiry waits for the next run.
    expect(found).toMatchObject([{ id: runId, status: "completed", considered: 3, drafted: 2, skipped: 1 }]);
    expect(found[0]!.decisions.map((d) => d.reason).sort()).toEqual(["model_error", null, null]);
    expect(model.prompts).toHaveLength(1);
    await match(task(runId), { status: "done", attempts: 2, last_failure: "lease_expired", result: { drafted: 2, skipped: 1 } });
    expect(await agent.takeStep(step!)).toBeNull(); await eq(steps(runId), []);
    await match(agent.runScheduled(w.a, uid()), { status: "completed", considered: 1, drafted: 1 });
  });

  it("lets a caller with the same key continue it too, so no scheduler is needed", async () => {
    await w.dueInquiries(3);
    const { slot, runId } = await died(); w.clk.add(LEASE);
    await match(w.agent(fm()).runScheduled(w.a, slot), { id: runId, status: "completed", considered: 3, drafted: 2 });
    await match(task(runId), { status: "done", attempts: 2 });
  });

  it("lets a worker that wakes after its lease write nothing, not even the end of the run", async () => {
    await w.dueInquiries(1);
    const slot = uid(), runId = idOf(slot), [late, next] = [held(), held()], reports: unknown[] = [];
    const first = agentOn((t, fn, o) => w.database.db.tenant(t, fn, o), late.model, reports).runScheduled(w.a, slot);
    await late.busy; w.clk.add(LEASE); await w.dueInquiries(1);
    // The next worker skips the inquiry whose answer it cannot know, and asks about the one that is due since.
    const second = w.agent(next.model).takeStep((await steps(runId))[0]!); await next.busy;
    late.answer(); await match(first, { id: runId, status: "running" }); expect(reports).toEqual([]);
    await match(task(runId), { status: "claimed", attempts: 2 });
    next.answer(); await match(second, { status: "completed", considered: 2, drafted: 1, skipped: 1 });
    await match(task(runId), { status: "done", attempts: 2, last_failure: "lease_expired" });
  });

  it("leaves the call of a late worker open, whatever its answer is, so that the next worker does not ask again", async () => {
    for (const say of [() => text, () => { throw new Error("late"); }, () => ({ subject: "", body: "" })]) {
      await w.dueInquiries(1);
      const slot = uid(), runId = idOf(slot), late = held(say), model = fm(), first = w.agent(late.model).runScheduled(w.a, slot);
      await late.busy; const out = await calls(runId); expect(out).toMatchObject([{ outcome: "started", first: true }]); w.clk.add(LEASE);
      // The answer comes when the next worker has the run, and before it reaches the inquiry.
      let answered = false;
      const next = agentOn(async (t, fn, o) => {
        if (!answered && (await task(runId)).attempts === 2) { answered = true; late.answer(); await match(first, { id: runId, status: "running" }); }
        return w.database.db.tenant(t, fn, o);
      }, model);
      await match(next.takeStep((await steps(runId))[0]!), { status: "completed", considered: 1, drafted: 0, skipped: 1,
        decisions: [{ reason: "model_error" }] });
      expect([answered, late.model.prompts.length, model.prompts.length]).toEqual([true, 1, 0]); await eq(calls(runId), out);
      await match(w.agent(fm()).runScheduled(w.a, uid()), { drafted: 1 });
    }
  });

  it("asks the model nothing more once its lease has ended, and leaves the rest to the next claim", async () => {
    await w.dueInquiries(3);
    const { runId } = await died(1), model = fm(), reports: unknown[] = []; let ended = false; w.clk.add(LEASE);
    const slow = agentOn(async (t, fn, o) => {
      const result = await w.database.db.tenant(t, fn, o);
      if (!ended && (await w.rows("SELECT 1 FROM agent_followups WHERE run_id=$1 AND outcome='drafted'", [runId])).length) {
        expect(Number(new Date(String((await task(runId)).lease_expires_at))) - w.clk.clock.now().getTime()).toBe(LEASE);
        ended = true; w.clk.add(LEASE);
      }
      return result;
    }, model, reports);
    expect(await slow.takeStep((await steps(runId))[0]!)).toBeNull(); expect([model.prompts.length, reports]).toEqual([1, []]);
    await match(run(runId), { status: "running" });
    await match(w.agent(fm()).takeStep((await steps(runId))[0]!), { status: "completed", considered: 3, drafted: 2, skipped: 1 });
    await match(task(runId), { status: "done", attempts: 3 });
  });

  it("pays for no call, settles none and writes no draft when its lease ends while a step waits for a lock", async () => {
    const hold = (sql: string) => holdLock(w.service, sql, [w.a]);
    for (const [asked, sql] of [[0, "SELECT pg_advisory_xact_lock(hashtextextended('model-budget:' || $1::uuid::text, 0))"],
      [1, "SELECT 1 FROM crm_contacts WHERE tenant_id=$1 FOR UPDATE"],
      [1, "SELECT 1 FROM agent_runs WHERE tenant_id=$1 AND status='running' FOR UPDATE"]] as const) {
      await w.dueInquiries(1);
      const slot = uid(), runId = idOf(slot); let lock = asked ? undefined : await hold(sql);
      const model = fm(async () => { lock = await hold(sql); return text; }), late = w.agent(model).runScheduled(w.a, slot);
      while (!lock) await new Promise((done) => setTimeout(done, 5));
      await waitForLock(w.database.pool, lock.pid); w.clk.add(LEASE); lock.release(); await lock.done;
      await match(late, { id: runId, status: "running" }); expect(model.prompts).toHaveLength(asked);
      expect(await w.rows("SELECT 1 FROM agent_followups WHERE run_id=$1", [runId])).toHaveLength(0);
      // Only a call that was still out when the lease ended is not made again.
      const open = sql.includes("agent_runs"); expect(await calls(runId)).toMatchObject(asked ? [{ outcome: open ? "started" : "ok" }] : []);
      await match(w.agent(fm()).takeStep((await steps(runId))[0]!), { status: "completed", drafted: open ? 0 : 1, skipped: open ? 1 : 0 });
    }
  });

  it("leaves a slow worker its run, and holds the lease for as long as its own model timeout needs", async () => {
    await w.dueInquiries(3);
    const slot = uid(), runId = idOf(slot), other = w.agent(fm()); let looks = 0, open = 0;
    const slow = createFollowUpAgent(w.deps(), { maxCandidatesPerRun: 3, modelTimeoutMs: 600_000, model: fm(async () => {
      w.clk.add(599_000); looks += 1; const found = await steps(runId); open += found.length;
      for (const s of found) await other.takeStep(s);
      return text;
    }) });
    await match(slow.runScheduled(w.a, slot), { status: "completed", drafted: 3, skipped: 0 }); expect([looks, open]).toEqual([3, 0]);
  });

  it("decides no more in one claim than its worker may, whatever the run was opened with", async () => {
    await w.dueInquiries(5);
    const { runId } = await died(1), small = w.agent(fm(), 2); w.clk.add(LEASE);
    await match(small.takeStep((await steps(runId))[0]!), { id: runId, status: "completed", considered: 2 });
    await match(w.agent(fm()).runScheduled(w.a, uid()), { status: "completed", drafted: 4 });
  });

  it("queues the run again after an error, waits, and finishes it", async () => {
    await w.dueInquiries(2);
    const slot = uid(), runId = idOf(slot), agent = w.agent(fm());
    await expect(flaky(/^INSERT INTO agent_followups/, 2).runScheduled(w.a, slot)).rejects.toThrow("connection reset");
    await match(task(runId), { status: "queued", attempts: 1, last_failure: "worker_error" });
    await match(agent.runScheduled(w.a, slot), { status: "running" }); await eq(steps(runId), []);
    w.clk.add(MIN / 2); const [step] = await steps(runId); expect(step).toMatchObject({ step: "claim" });
    await match(agent.takeStep(step!), { id: runId, status: "completed", drafted: 2 });
    await match(task(runId), { status: "done", attempts: 2 });
    // A caller with the same key can do that too.
    await w.dueInquiries(1); const again = uid();
    await expect(flaky(/^INSERT INTO agent_followups/).runScheduled(w.a, again)).rejects.toThrow("connection reset");
    w.clk.add(MIN / 2); await match(agent.runScheduled(w.a, again), { status: "completed", drafted: 1 });
  });

  it("closes as stalled a run whose task has failed for good", async () => {
    await w.dueInquiries(1);
    const { slot, runId } = await died(1), seat = createSeatSession(w.deps(), w.a, "assistant"), id = String((await task(runId)).id);
    for (const n of [1, 2, 3]) { w.clk.add(LEASE); await seat.expire(id, n); if (n < 3) await seat.claim(id, LEASE); }
    await match(task(runId), { status: "failed", last_failure: "lease_expired" });
    await match(w.agent(fm()).runScheduled(w.a, slot), { status: "stopped", stopReason: "stalled" });
  });

  it("reports an error of its own steps, and never as a run that goes on", async () => {
    await w.dueInquiries(2); const slot = uid(), runId = idOf(slot), agent = w.agent(fm());
    await expect(flaky(/INSERT INTO agent_tasks/).runScheduled(w.a, slot)).rejects.toThrow("connection reset"); await eq(tasks(runId), []);
    // The run is closed before its task: when that fails, the next claim only closes the task.
    await expect(flaky(/^UPDATE agent_tasks SET .*result=/).runScheduled(w.a, slot)).rejects.toThrow("connection reset");
    const model = fm(); await match(run(runId), { status: "completed", drafted: 2 }); await match(task(runId), { status: "claimed" });
    w.clk.add(LEASE); expect(await w.agent(model).takeStep((await steps(runId))[0]!)).toBeNull(); expect(model.prompts).toHaveLength(0);
    await match(task(runId), { status: "done", attempts: 2, result: { status: "completed", drafted: 2 } });
    await expect(agent.takeStep({ step: "claim", tenantId: w.a, taskId: uid(), seat: "assistant", type: TYPE, attempt: 0 })).rejects.toBeInstanceOf(TenantDenied);
    await w.dueInquiries(1); // The stop cancels the task first, so its failure cannot be written: the first error is the one to report.
    await expect(flaky(/^INSERT INTO agent_followups/, 1, stop).runScheduled(w.a, uid())).rejects.toThrow("connection reset"); await resume();
  });

  it("lets one of two callers with one key work the run, also when the global switch stops it", async () => {
    await w.dueInquiries(2);
    for (const kill of [false, true]) {
      const { answer, busy, model } = held(), agent = w.agent(model), slot = uid(), first = agent.runScheduled(w.a, slot);
      await busy; if (kill) await globalSwitch(true);
      await match(agent.runScheduled(w.a, slot), { status: "running" }); answer();
      await match(first, kill ? { status: "stopped", stopReason: "global_killed", drafted: 0 } : { status: "completed", drafted: 2 });
      await match(task(idOf(slot)), { status: "done", attempts: 1, last_failure: null }); await globalSwitch(false);
      if (!kill) { expect(model.prompts).toHaveLength(2); await w.dueInquiries(2); }
    }
  });

  it("answers one end of the run to everyone when a late caller finds the global switch on", async () => {
    for (const finished of [true, false]) {
      await w.dueInquiries(1);
      const slot = uid(), runId = idOf(slot);
      await expect(flaky(/^INSERT INTO agent_followups/).runScheduled(w.a, slot)).rejects.toThrow("connection reset"); w.clk.add(MIN / 2);
      let calls = 0, first: Promise<unknown> | undefined;
      const { answer, busy, model } = held(), worker = w.agent(finished ? fm() : model);
      // The late caller has read the task as queued. Before its claim the first one takes it, or finishes the run, and the switch goes on.
      const late = agentOn(async (t, fn, o) => {
        if ((calls += 1) === 4) { first = worker.runScheduled(w.a, slot); await (finished ? first : busy); await globalSwitch(true); }
        return w.database.db.tenant(t, fn, o);
      });
      const end = finished ? { id: runId, status: "completed", drafted: 1 } : { id: runId, status: "stopped", stopReason: "global_killed", drafted: 0 };
      await match(late.runScheduled(w.a, slot), end); await globalSwitch(false); answer(); await match(first, end);
      await match(task(runId), { status: "done", attempts: 2, result: { status: end.status, drafted: end.drafted } });
    }
  });

  it("closes the run without work when a stop or the plan refuses its claim", async () => {
    for (const [on, off, stopReason, left] of [
      [stop, resume, "tenant_killed", []], [() => globalSwitch(true), () => globalSwitch(false), "global_killed", [{ status: "queued" }]],
      [() => readOnly(true), () => readOnly(false), "cost_cap", []],
    ] as const) {
      await w.dueInquiries(1);
      const slot = uid(), runId = idOf(slot), model = fm(); let started = false;
      const agent = agentOn(async (t, fn, o) => {
        if (!started && (await w.rows("SELECT 1 FROM agent_runs WHERE id=$1", [runId])).length) { started = true; await on(); }
        return w.database.db.tenant(t, fn, o);
      }, model);
      await match(agent.runScheduled(w.a, slot), { status: "stopped", stopReason, considered: 0 });
      expect(await tasks(runId)).toMatchObject(left); await off();
      for (const s of await steps(runId)) expect(await agent.takeStep(s)).toBeNull();
      expect(model.prompts).toHaveLength(0); await eq(steps(runId), []);
    }
  });

  it("ends a run with its task when the tenant stop comes, even if an owner resumes at once", async () => {
    await w.dueInquiries(3);
    const slot = uid(), model = fm(async () => { await stop(); await resume(); return text; });
    await match(w.agent(model).runScheduled(w.a, slot), { status: "stopped", stopReason: "tenant_killed", drafted: 0 });
    expect(model.prompts).toHaveLength(1); await match(task(idOf(slot)), { status: "cancelled", result: null });
    const dead = await died(1), [failed, finished] = [uid(), uid()];
    await expect(flaky(/^INSERT INTO agent_followups/).runScheduled(w.a, failed)).rejects.toThrow("connection reset");
    await expect(flaky(/^UPDATE agent_tasks SET .*result=/).runScheduled(w.a, finished)).rejects.toThrow("connection reset");
    await match(stop(), { result: { cancelledTasks: 3 } }); await resume();
    await match(run(idOf(finished)), { status: "completed" }); // It had ended before the stop.
    for (const s of [dead.slot, failed]) {
      const { drafted } = await run(idOf(s)), model = fm();
      await match(w.agent(model).runScheduled(w.a, s), { status: "stopped", stopReason: "tenant_killed", drafted });
      expect(model.prompts).toHaveLength(0); await match(task(idOf(s)), { status: "cancelled" });
    }
  });

  it("stops a run whose worker's clock is ahead", async () => {
    await w.dueInquiries(1);
    const slot = uid(), ahead = { now: () => new Date(w.clk.clock.now().getTime() + 500) };
    const agent = createFollowUpAgent({ ...w.deps(), clock: ahead }, { maxCandidatesPerRun: 1, model: fm(async () => { await stop(); return text; }) });
    await match(agent.runScheduled(w.a, slot), { status: "stopped", stopReason: "tenant_killed", drafted: 0 });
    await match(w.o().getAgentStop(), { stopped: true }); await resume();
  });

  it("takes no step that a stop, the global switch or the plan refuses, and calls none of that an error", async () => {
    await w.dueInquiries(4);
    for (const [on, off] of [[() => globalSwitch(true), () => globalSwitch(false)], [() => readOnly(true), () => readOnly(false)], [stop, resume]] as const) {
      const { runId } = await died(1); w.clk.add(LEASE); const [step] = await steps(runId); expect(step).toMatchObject({ step: "expire" });
      await on(); expect(await w.agent(fm()).takeStep(step!)).toBeNull(); await off();
    }
  });

  it("counts a run as stalled only when nobody has it, and leaves a stalled run closed", async () => {
    await w.dueInquiries(1);
    const { runId } = await died(1), next = w.agent(fm());
    const stalled = async () => (await w.service((tx) => stalledRuns(tx, w.clk.clock.now(), MIN))).filter((r) => r.runId === runId);
    w.clk.add(LEASE - 1); await eq(stalled(), []); expect(await next.stallRun(w.a, runId)).toBeNull(); await match(run(runId), { status: "running" });
    w.clk.add(1); expect(await stalled()).toHaveLength(1);
    w.clk.add(HOUR); await match(next.stallRun(w.a, runId), { status: "stopped", stopReason: "stalled" });
    for (const s of await steps(runId)) expect(await next.takeStep(s)).toBeNull();
    await match(task(runId), { status: "done", result: { status: "stopped", stopReason: "stalled", drafted: 0 } });
  });
});
