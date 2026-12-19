// Runner heartbeats (plans.md PL-26)
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, type TestDatabase } from "@zs/db/testing";
import { createRunnerHeartbeats, followUpHeartbeatSeconds, withHeartbeats, type RunnerBeat } from "../src/runner-heartbeat.js";

let database: TestDatabase;
beforeAll(async () => { database = await createTestDatabase(); });
afterAll(async () => { await database?.close(); });

const service = <T>(work: (tx: Transaction) => Promise<T>) => asService(database.servicePool, work);
const stored = async () => (await service((tx) => tx.query<{ runner: string; beat_at: Date; fresh_for_seconds: number }>(
  "SELECT runner, beat_at, fresh_for_seconds FROM runner_heartbeats ORDER BY runner"))).rows;
const reset = () => database.pool.query("TRUNCATE runner_heartbeats");
const BEATS: readonly RunnerBeat[] = [{ runner: "followup", freshForSeconds: 7200 }, { runner: "templated", freshForSeconds: 7200 }];
const manual = (at = Date.parse("2026-11-20T10:00:00.000Z")) =>
  ({ clock: { now: () => new Date(at) }, advance: (ms: number) => { at += ms; } });

describe("createRunnerHeartbeats & withHeartbeats", () => {
  it("writes DB-stamped rows, advances them, and throttles each runner to once a minute", async () => {
    await reset();
    const time = manual();
    let calls = 0;
    const counted = (async (w: (tx: Transaction) => Promise<unknown>) => { calls += 1; return service(w); }) as typeof service;
    const beats = createRunnerHeartbeats({ service: counted, clock: time.clock });
    const before = Date.now();
    await beats.beat(BEATS);
    const first = await stored();
    expect(first.map((r) => [r.runner, r.fresh_for_seconds])).toEqual([["followup", 7200], ["templated", 7200]]);
    expect(first.every((r) => r.beat_at.getTime() >= before - 5_000)).toBe(true);
    await beats.beat(BEATS);
    time.advance(59_999);
    await beats.beat(BEATS);
    expect(calls).toBe(1);
    await beats.beat([{ runner: "delivery_email", freshForSeconds: 1800 }]);
    expect(calls).toBe(2);
    time.advance(1);
    await beats.beat([{ runner: "followup", freshForSeconds: 3600 }]);
    expect(calls).toBe(3);
    const second = (await stored()).find((r) => r.runner === "followup")!;
    expect(second.fresh_for_seconds).toBe(3600);
    expect(second.beat_at.getTime()).toBeGreaterThanOrEqual(first.find((r) => r.runner === "followup")!.beat_at.getTime());
  });

  it("never throws on failure, retries next run, keeps one write in flight, and caps hangs", async () => {
    await reset();
    const [time, report] = [manual(), vi.fn()];
    let broken = true;
    const flaky = (async (w: (tx: Transaction) => Promise<unknown>) => {
      if (broken) throw new Error("connection refused");
      return service(w);
    }) as typeof service;
    const beats = createRunnerHeartbeats({ service: flaky, clock: time.clock, report });
    await expect(beats.beat(BEATS)).resolves.toBeUndefined();
    expect([report.mock.calls.length, await stored()]).toEqual([1, []]);
    broken = false;
    await beats.beat(BEATS);
    expect(await stored()).toHaveLength(2);

    await reset();
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = (async (w: (tx: Transaction) => Promise<unknown>) => {
      calls += 1;
      await gate;
      return service(w);
    }) as typeof service;
    const concurrent = createRunnerHeartbeats({ service: slow, clock: time.clock });
    const first = concurrent.beat(BEATS);
    await concurrent.beat(BEATS);
    expect(calls).toBe(1);
    release();
    await first;
    expect(await stored()).toHaveLength(2);

    let hungCalls = 0;
    const hung = (() => { hungCalls += 1; return new Promise(() => undefined); }) as unknown as typeof service;
    const capped = createRunnerHeartbeats({ service: hung, clock: time.clock, report, capMs: 20 });
    await expect(capped.beat(BEATS)).resolves.toBeUndefined();
    await capped.beat(BEATS);
    expect([report.mock.calls.length, hungCalls]).toEqual([2, 1]);
    time.advance(60_000);
    await capped.beat(BEATS);
    expect(hungCalls).toBe(2);
    expect([followUpHeartbeatSeconds(60, 300_000), followUpHeartbeatSeconds(5, 300_000), followUpHeartbeatSeconds(5, 3_600_000)])
      .toEqual([7200, 600, 7200]);
  });

  it("withHeartbeats beats on completed/idle runs and skips throws or all-failed runs", async () => {
    const wrap = (result: object | Error) => {
      const beat = vi.fn(async () => undefined);
      const run = vi.fn(async () => { if (result instanceof Error) throw result; return result; });
      return { beat, runner: withHeartbeats({ run, close: () => "kept" }, { job: "delivery", heartbeats: { beat }, beats: BEATS }) };
    };
    const ok = wrap({ passes: 1, claimed: 2, sent: 2, errors: 0 });
    expect([await ok.runner.run(), ok.runner.close()]).toEqual([{ passes: 1, claimed: 2, sent: 2, errors: 0 }, "kept"]);
    expect(ok.beat).toHaveBeenCalledWith(BEATS);
    const idle = wrap({ passes: 1, claimed: 0, sent: 0, errors: 0 });
    await idle.runner.run();
    expect(idle.beat).toHaveBeenCalledTimes(1);
    const threw = wrap(new Error("database down"));
    await expect(threw.runner.run()).rejects.toThrow("database down");
    const failed = wrap({ passes: 1, claimed: 3, sent: 0, retried: 0, blocked: 0, dead: 0, errors: 3 });
    await failed.runner.run();
    expect([threw.beat.mock.calls.length, failed.beat.mock.calls.length]).toEqual([0, 0]);
  });
});
