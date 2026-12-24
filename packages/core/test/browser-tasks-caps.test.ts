import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserConfig, FAKE_MODEL_PRICES } from "../src/index.js";
import { CALL_COST, HOUR, SMALL_STEP, STEP_PRICE, expectErr, holdLock, match, openBrowserEnv, uid } from "./edge-helpers.js";

const RESERVE = 100, stops = (rs: { stop: string | null }[]) => rs.map((r) => r.stop).sort();
let env: Awaited<ReturnType<typeof openBrowserEnv>>;
type W = Awaited<ReturnType<typeof env.world>>;
type L = { runId: string; token: string };
const inflight = (t: string, id: string) => env.one<{ steps_inflight: number; reserved_cost_micros: string }>(
  "SELECT steps_inflight,reserved_cost_micros::text FROM browser_runs WHERE tenant_id=$1 AND id=$2", [t, id]);

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", SMALL_STEP, true); });
afterEach(() => env.closeSites());
afterAll(() => env?.close());

describe("admission reserves and daily cost (BT-9)", () => {
  it("admits one of two concurrent steps under run cost cap, step cap, and daily cost cap", async () => {
    const w = await env.world(), r1 = await w.requestRun({ maxCostMicros: RESERVE + 50 }), l1 = await w.claim();
    expect(stops(await Promise.all([w.runner.control(l1), w.runner.control(l1)]))).toEqual(["cost_cap", null]);
    expect((await w.runner.appendEvent(l1, w.step)).stop).toBeNull();
    const run1 = (await w.run(r1.result.id))!;
    expect([run1.costMicros, run1.costMicros <= run1.maxCostMicros]).toEqual([CALL_COST, true]);
    await w.runner.finish(l1, { outcome: "stopped", reason: "cost_cap" });
    await match(w.wallet(), { reserved: 0, balance: 100_000 - STEP_PRICE });
    const r2 = await w.requestRun({ maxSteps: 1 }), l2 = await w.claim();
    await match(w.wallet(), { reserved: STEP_PRICE });
    expect(stops(await Promise.all([w.runner.control(l2), w.runner.control(l2)]))).toEqual([null, "step_cap"]);
    expect([(await w.runner.appendEvent(l2, w.step)).stop, (await w.runner.appendEvent(l2, w.step)).stop]).toEqual([null, "step_cap"]);
    await match(w.run(r2.result.id), { status: "stopped", stopReason: "step_cap", steps: 1 });
    await match(w.wallet(), { reserved: 0, balance: 100_000 - 2 * STEP_PRICE });
    const wd = await env.world({ maxCostMicrosPerDay: RESERVE + 50 });
    await wd.requestRun(); await wd.requestRun();
    const [a, b] = [await wd.claim(), await wd.claim()];
    expect(stops(await Promise.all([wd.runner.control(a), wd.runner.control(b)]))).toEqual(["cost_cap", null]);
    for (const l of [a, b]) await wd.runner.finish(l, { outcome: "stopped", reason: "cost_cap" });
    await match(wd.wallet(), { reserved: 0 });
  });

  it("counts usage recorded now by a run requested over 24 hours ago", async () => {
    const w = await env.world({ maxCostMicrosPerDay: RESERVE + 50 });
    env.clk.add(-25 * HOUR); await w.requestRun(); env.clk.add(25 * HOUR);
    const l = await w.claim();
    expect((await w.runner.control(l)).stop).toBeNull();
    await w.runner.appendEvent(l, w.step);
    await match(w.o.getStatus(), { costTodayMicros: CALL_COST });
    expect((await w.runner.control(l)).stop).toBe("cost_cap");
  });
});

describe("caps on events/results, abandoned reservations, locks and price changes (BT-9, BT-12)", () => {
  it.each([
    ["step_cap", { maxSteps: 1 }, async (w: W, l: L) => {
      expect((await w.runner.appendEvent(l, w.step)).stop).toBeNull();
    }, 100_000 - STEP_PRICE, 1],
    ["deadline", { deadlineMs: 1000 }, async () => { env.clk.add(2000); }, undefined, undefined],
    ["killed", {}, async (w: W) => { await w.s.kill({ note: "wrong supplier" }, uid()); }, undefined, undefined],
  ] as const)("closes %s on an event violating the cap", async (reason, opts, trigger, balance, steps) => {
    const w = await env.world(), req = await w.requestRun(opts), l = await w.claim();
    expect((await w.runner.control(l)).stop).toBeNull();
    await trigger(w, l);
    expect((await w.runner.appendEvent(l, w.step)).stop).toBe(reason);
    await match(w.run(req.result.id), { status: "stopped", stopReason: reason, ...(steps ? { steps } : {}) });
    await match(w.wallet(), { reserved: 0, ...(balance ? { balance } : {}) });
  });

  it("closes read_done past deadline as deadline, completes inside caps, and charges original price", async () => {
    const w = await env.world(), req = await w.requestRun({ deadlineMs: 1000 }), l1 = await w.claim();
    expect([(await w.runner.control(l1)).stop, (await w.runner.appendEvent(l1, w.step)).stop]).toEqual([null, null]);
    env.clk.add(2000);
    await match(w.runner.finish(l1, { outcome: "read_done" }), { status: "stopped", stopReason: "deadline" });
    await match(w.run(req.result.id), { status: "stopped", stopReason: "deadline", steps: 1 });
    await match(w.wallet(), { reserved: 0, balance: 100_000 - STEP_PRICE });
    await w.requestRun(); const l2 = await w.claim();
    await match(w.wallet(), { reserved: STEP_PRICE * 25 });
    expect((await w.runner.control(l2)).stop).toBeNull();
    await w.runner.appendEvent(l2, w.step);
    const changed = w.runnerWith(browserConfig({
      stepPrice: 100, modelPrices: FAKE_MODEL_PRICES, allowLoopback: true, ...SMALL_STEP,
    }));
    await match(changed.finish(l2, { outcome: "read_done" }), { status: "completed", steps: 1 });
    await match(w.wallet(), { reserved: 0, balance: 100_000 - 2 * STEP_PRICE });
  });

  it("clears reservations and keeps RESERVE on model_error, lease expiry, stalled close and read_done cap", async () => {
    const w = await env.world({ maxCostMicrosPerDay: RESERVE + 50 }), r1 = await w.requestRun(), l1 = await w.claim();
    await w.requestRun();
    expect((await w.runner.control(l1)).stop).toBeNull();
    await w.runner.finish(l1, { outcome: "stopped", reason: "model_error" });
    expect([await inflight(w.tenantId, r1.result.id), (await w.run(r1.result.id))!.costMicros])
      .toEqual([{ steps_inflight: 0, reserved_cost_micros: "0" }, RESERVE]);
    await match(w.o.getStatus(), { costTodayMicros: RESERVE, blockedBy: "cost_cap" });
    await expectErr(w.requestRun(), "Conflict", "cost_cap");
    expect([await w.runner.claim(),
      await env.one("SELECT status,stop_reason FROM browser_runs WHERE tenant_id=$1 AND id<>$2", [w.tenantId, r1.result.id])])
      .toEqual([null, { status: "stopped", stop_reason: "cost_cap" }]);
    const w2 = await env.world(), r2 = await w2.requestRun(), l2 = await w2.claim();
    expect((await w2.runner.control(l2)).stop).toBeNull();
    env.clk.add(env.config.leaseMs + 1000);
    expect([await w2.runner.claim() !== null, (await w2.run(r2.result.id))!.costMicros, await inflight(w2.tenantId, r2.result.id)])
      .toEqual([true, RESERVE, { steps_inflight: 0, reserved_cost_micros: "0" }]);
    const r3 = await w2.requestRun({ deadlineMs: 1000 }), l3 = await w2.claim();
    expect((await w2.runner.control(l3)).stop).toBeNull();
    env.clk.add(1000 + env.config.stallGraceMs + 1000);
    expect(await w2.runner.closeStalledRuns()).toBe(1);
    await match(w2.run(r3.result.id), { status: "stopped", stopReason: "stalled", costMicros: RESERVE });
    const w3 = await env.world(), r4 = await w3.requestRun({ maxCostMicros: 200 }), l4 = await w3.claim();
    expect([(await w3.runner.control(l4)).stop, (await w3.runner.control(l4)).stop]).toEqual([null, null]);
    const big = { lane: "personal_data" as const, model: "fake-follow-up", inputTokens: 240, outputTokens: 88 };
    expect((await w3.runner.appendEvent(l4, { action: "open", url: `${w3.site.origin}/invoices`, usage: big })).stop).toBeNull();
    await match(w3.runner.finish(l4, { outcome: "read_done" }), { status: "stopped", stopReason: "cost_cap", costMicros: 250 });
    await match(w3.run(r4.result.id), { status: "stopped", stopReason: "cost_cap" });
  });

  it.each([
    ["control past lease on the company budget lock", (w: W) => ({
      sql: "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", params: [`model-budget:${w.tenantId}`],
    }), (w: W, l: L) => w.runner.control(l)],
    ["event past lease on run lock", (_w: W, id: string) => ({
      sql: "SELECT 1 FROM browser_runs WHERE id=$1 FOR UPDATE", params: [id],
    }), (w: W, l: L) => w.runner.appendEvent(l, w.step)],
  ])("refuses %s", async (_label, spec, act) => {
    const w = await env.world(), req = await w.requestRun({ deadlineMs: 600_000 }), l = await w.claim();
    const { sql, params } = spec(w, req.result.id), lock = await holdLock(env.service, sql, params);
    const pending = act(w, l).then(() => "ok", (e: Error) => e.constructor.name);
    await new Promise((r) => setTimeout(r, 300));
    env.clk.add(env.config.leaseMs + 5000); lock.release(); await lock.done;
    expect(await pending).toBe("TenantDenied");
  });
});
