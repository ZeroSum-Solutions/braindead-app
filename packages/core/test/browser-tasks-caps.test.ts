// Browser task caps under concurrency and at accept time (BT-9, BT-12).
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserConfig, FAKE_MODEL_PRICES, type FixtureSite } from "../src/index.js";
import { holdLock, HOUR, openBrowserEnv } from "./edge-helpers.js";

const STEP_PRICE = 10, CALL_COST = 87, RESERVE = 100;
const USAGE = { lane: "personal_data" as const, model: "fake-follow-up", inputTokens: 120, outputTokens: 60 };
const step = (site: FixtureSite) => ({ action: "open" as const, url: `${site.origin}/invoices`, usage: USAGE });
const stops = (rs: { stop: string | null }[]) => rs.map((r) => r.stop).sort();

let env: Awaited<ReturnType<typeof openBrowserEnv>>;
type W = Awaited<ReturnType<typeof env.world>>;
type L = { runId: string; token: string };
const inflight = (t: string, id: string) => env.rows<{ steps_inflight: number; reserved_cost_micros: string }>(
  "SELECT steps_inflight,reserved_cost_micros::text FROM browser_runs WHERE tenant_id=$1 AND id=$2", [t, id]);

beforeAll(async () => { env = await openBrowserEnv("2026-10-20T12:00:00.000Z", RESERVE, true); });
afterEach(() => env.closeSites());
afterAll(() => env?.close());

describe("admission reserves and daily cost (BT-9)", () => {
  it("admits one of two concurrent steps under run cost cap, step cap, and daily cost cap", async () => {
    const w = await env.world(), r1 = await w.requestRun({ maxCostMicros: RESERVE + 50 }), l1 = await w.claim();
    expect(stops(await Promise.all([w.runner.control(l1), w.runner.control(l1)]))).toEqual(["cost_cap", null]);
    expect((await w.runner.appendEvent(l1, step(w.site))).stop).toBeNull();
    const run1 = (await w.run(r1.result.id))!;
    expect(run1.costMicros).toBe(CALL_COST);
    expect(run1.costMicros).toBeLessThanOrEqual(run1.maxCostMicros);
    await w.runner.finish(l1, { outcome: "stopped", reason: "cost_cap" });
    expect(await w.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - STEP_PRICE });

    const r2 = await w.requestRun({ maxSteps: 1 }), l2 = await w.claim();
    expect(await w.wallet()).toMatchObject({ reserved: STEP_PRICE });
    expect(stops(await Promise.all([w.runner.control(l2), w.runner.control(l2)]))).toEqual([null, "step_cap"]);
    const evs = [await w.runner.appendEvent(l2, step(w.site)), await w.runner.appendEvent(l2, step(w.site))];
    expect(evs.map((e) => e.stop)).toEqual([null, "step_cap"]);
    expect(await w.run(r2.result.id)).toMatchObject({ status: "stopped", stopReason: "step_cap", steps: 1 });
    expect(await w.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - 2 * STEP_PRICE });

    const wd = await env.world({ maxCostMicrosPerDay: RESERVE + 50 });
    await wd.requestRun(); await wd.requestRun();
    const [a, b] = [await wd.claim(), await wd.claim()];
    expect(stops(await Promise.all([wd.runner.control(a), wd.runner.control(b)]))).toEqual(["cost_cap", null]);
    for (const l of [a, b]) await wd.runner.finish(l, { outcome: "stopped", reason: "cost_cap" });
    expect(await wd.wallet()).toMatchObject({ reserved: 0 });
  });

  it("counts usage recorded now by a run requested over 24 hours ago", async () => {
    const w = await env.world({ maxCostMicrosPerDay: RESERVE + 50 });
    env.clk.add(-25 * HOUR); await w.requestRun(); env.clk.add(25 * HOUR);
    const l = await w.claim();
    expect((await w.runner.control(l)).stop).toBeNull();
    await w.runner.appendEvent(l, step(w.site));
    expect(await w.sessionFor(w.owner).getStatus()).toMatchObject({ costTodayMicros: CALL_COST });
    expect((await w.runner.control(l)).stop).toBe("cost_cap");
  });
});

describe("caps on events/results, abandoned reservations, locks and price changes (BT-9, BT-12)", () => {
  it.each([
    ["step_cap", { maxSteps: 1 }, async (w: W, l: L) => {
      expect((await w.runner.appendEvent(l, step(w.site))).stop).toBeNull();
    }, 100_000 - STEP_PRICE, 1],
    ["deadline", { deadlineMs: 1000 }, async () => { env.clk.add(2000); }, undefined, undefined],
    ["killed", {}, async (w: W) => {
      await w.sessionFor(w.staff).kill({ note: "wrong supplier" }, randomUUID());
    }, undefined, undefined],
  ] as const)("closes %s on an event violating the cap", async (reason, opts, trigger, balance, steps) => {
    const w = await env.world(), req = await w.requestRun(opts), l = await w.claim();
    expect((await w.runner.control(l)).stop).toBeNull();
    await trigger(w, l);
    expect((await w.runner.appendEvent(l, step(w.site))).stop).toBe(reason);
    const exp = steps === undefined ? { status: "stopped", stopReason: reason } : { status: "stopped", stopReason: reason, steps };
    expect(await w.run(req.result.id)).toMatchObject(exp);
    expect(await w.wallet()).toMatchObject(balance === undefined ? { reserved: 0 } : { reserved: 0, balance });
  });

  it("closes read_done past deadline as deadline, completes inside caps, and charges original price", async () => {
    const w = await env.world(), req = await w.requestRun({ deadlineMs: 1000 }), l1 = await w.claim();
    expect((await w.runner.control(l1)).stop).toBeNull();
    expect((await w.runner.appendEvent(l1, step(w.site))).stop).toBeNull();
    env.clk.add(2000);
    expect(await w.runner.finish(l1, { outcome: "read_done" })).toMatchObject({ status: "stopped", stopReason: "deadline" });
    expect(await w.run(req.result.id)).toMatchObject({ status: "stopped", stopReason: "deadline", steps: 1 });
    expect(await w.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - STEP_PRICE });

    await w.requestRun();
    const l2 = await w.claim();
    expect(await w.wallet()).toMatchObject({ reserved: STEP_PRICE * 25 });
    expect((await w.runner.control(l2)).stop).toBeNull();
    await w.runner.appendEvent(l2, step(w.site));
    const changed = w.runnerWith(browserConfig({
      stepPrice: 100, modelPrices: FAKE_MODEL_PRICES, allowLoopback: true, stepModelReserveMicros: RESERVE,
    }));
    expect(await changed.finish(l2, { outcome: "read_done" })).toMatchObject({ status: "completed", steps: 1 });
    expect(await w.wallet()).toMatchObject({ reserved: 0, balance: 100_000 - 2 * STEP_PRICE });
  });

  it("clears reservations and keeps RESERVE on model_error, lease expiry, stalled close and read_done cap", async () => {
    const w = await env.world({ maxCostMicrosPerDay: RESERVE + 50 }), r1 = await w.requestRun(), l1 = await w.claim();
    expect((await w.runner.control(l1)).stop).toBeNull();
    await w.runner.finish(l1, { outcome: "stopped", reason: "model_error" });
    expect((await inflight(w.tenantId, r1.result.id))[0]).toEqual({ steps_inflight: 0, reserved_cost_micros: "0" });
    expect((await w.run(r1.result.id))!.costMicros).toBe(RESERVE);
    expect(await w.sessionFor(w.owner).getStatus()).toMatchObject({ costTodayMicros: RESERVE });
    await w.requestRun();
    expect(await w.runner.claim()).toBeNull();
    expect((await env.rows("SELECT status,stop_reason FROM browser_runs WHERE tenant_id=$1 AND id<>$2", [w.tenantId, r1.result.id]))[0])
      .toEqual({ status: "stopped", stop_reason: "cost_cap" });

    const w2 = await env.world(), r2 = await w2.requestRun(), l2 = await w2.claim();
    expect((await w2.runner.control(l2)).stop).toBeNull();
    env.clk.add(env.config.leaseMs + 1000);
    expect(await w2.runner.claim()).not.toBeNull();
    expect((await w2.run(r2.result.id))!.costMicros).toBe(RESERVE);
    expect((await inflight(w2.tenantId, r2.result.id))[0]).toEqual({ steps_inflight: 0, reserved_cost_micros: "0" });

    const r3 = await w2.requestRun({ deadlineMs: 1000 }), l3 = await w2.claim();
    expect((await w2.runner.control(l3)).stop).toBeNull();
    env.clk.add(1000 + env.config.stallGraceMs + 1000);
    expect(await w2.runner.closeStalledRuns()).toBe(1);
    expect(await w2.run(r3.result.id)).toMatchObject({ status: "stopped", stopReason: "stalled", costMicros: RESERVE });

    const w3 = await env.world(), r4 = await w3.requestRun({ maxCostMicros: 200 }), l4 = await w3.claim();
    expect((await w3.runner.control(l4)).stop).toBeNull();
    expect((await w3.runner.control(l4)).stop).toBeNull();
    const big = { lane: "personal_data" as const, model: "fake-follow-up", inputTokens: 240, outputTokens: 88 };
    expect((await w3.runner.appendEvent(l4, { action: "open", url: `${w3.site.origin}/invoices`, usage: big })).stop).toBeNull();
    expect(await w3.runner.finish(l4, { outcome: "read_done" }))
      .toMatchObject({ status: "stopped", stopReason: "cost_cap", costMicros: 250 });
    expect(await w3.run(r4.result.id)).toMatchObject({ status: "stopped", stopReason: "cost_cap" });
  });

  it.each([
    ["control past lease on admission lock", (w: W) => ({
      sql: "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", params: [`browser-day:${w.tenantId}`],
    }), (w: W, l: L) => w.runner.control(l)],
    ["event past lease on run lock", (_w: W, id: string) => ({
      sql: "SELECT 1 FROM browser_runs WHERE id=$1 FOR UPDATE", params: [id],
    }), (w: W, l: L) => w.runner.appendEvent(l, step(w.site))],
  ])("refuses %s", async (_label, spec, act) => {
    const w = await env.world(), req = await w.requestRun({ deadlineMs: 600_000 }), l = await w.claim();
    const { sql, params } = spec(w, req.result.id), lock = await holdLock(env.service, sql, params);
    const pending = act(w, l).then(() => "ok", (e: Error) => e.constructor.name);
    await new Promise((r) => setTimeout(r, 300));
    env.clk.add(env.config.leaseMs + 5000); lock.release(); await lock.done;
    expect(await pending).toBe("TenantDenied");
  });
});
