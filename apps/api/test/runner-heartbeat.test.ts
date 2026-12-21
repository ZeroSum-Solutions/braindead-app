import { describe, expect, it, vi } from "vitest";
import { asService, type Transaction } from "@zs/db";
import { createRunnerHeartbeats, followUpHeartbeatSeconds, withHeartbeats, type RunnerBeat } from "../src/runner-heartbeat.js";
import { manualClock, useDb } from "./setup/t11-helpers.js";

const getDb = useDb();
const service = <T>(work: (tx: Transaction) => Promise<T>) => asService(getDb().servicePool, work);
const stored = async () => (await service((tx) => tx.query<{ runner: string; beat_at: Date; fresh_for_seconds: number }>(
  "SELECT runner, beat_at, fresh_for_seconds FROM runner_heartbeats ORDER BY runner"))).rows;
const reset = () => getDb().pool.query("TRUNCATE runner_heartbeats");
const BEATS: readonly RunnerBeat[] = [{ runner: "followup", freshForSeconds: 7200 }, { runner: "templated", freshForSeconds: 7200 }];

describe("createRunnerHeartbeats & withHeartbeats (PL-26)", () => {
  it("throttles DB-stamped beats, tolerates failures/concurrency/hangs, and wraps runners", async () => {
    await reset();
    const [time, report] = [manualClock("2026-11-20T10:00:00.000Z"), vi.fn()];
    let calls = 0;
    const counted = (async (w: (tx: Transaction) => Promise<unknown>) => { calls += 1; return service(w); }) as typeof service;
    const [beats, before] = [createRunnerHeartbeats({ service: counted, clock: time.clock }), Date.now()];
    await beats.beat(BEATS);
    const first = await stored();
    await beats.beat(BEATS);
    time.advance(59_999);
    await beats.beat(BEATS);
    expect([first.map((r) => [r.runner, r.fresh_for_seconds]), first.every((r) => r.beat_at.getTime() >= before - 5_000), calls])
      .toEqual([[["followup", 7200], ["templated", 7200]], true, 1]);
    await beats.beat([{ runner: "delivery_email", freshForSeconds: 1800 }]);
    expect(calls).toBe(2);
    time.advance(1);
    await beats.beat([{ runner: "followup", freshForSeconds: 3600 }]);
    const second = (await stored()).find((r) => r.runner === "followup")!;
    expect([calls, second.fresh_for_seconds, second.beat_at.getTime() >= first.find((r) => r.runner === "followup")!.beat_at.getTime()])
      .toEqual([3, 3600, true]);

    await reset();
    let broken = true;
    const flaky = (async (w: (tx: Transaction) => Promise<unknown>) => {
      if (broken) throw new Error("connection refused");
      return service(w);
    }) as typeof service;
    const fb = createRunnerHeartbeats({ service: flaky, clock: time.clock, report });
    await expect(fb.beat(BEATS)).resolves.toBeUndefined();
    expect([report.mock.calls.length, await stored()]).toEqual([1, []]);
    broken = false;
    await fb.beat(BEATS);
    expect(await stored()).toHaveLength(2);

    await reset();
    let release!: () => void;
    let [slowCalls, hungCalls] = [0, 0];
    const gate = new Promise<void>((r) => { release = r; });
    const slow = (async (w: (tx: Transaction) => Promise<unknown>) => { slowCalls += 1; await gate; return service(w); }) as typeof service;
    const concurrent = createRunnerHeartbeats({ service: slow, clock: time.clock });
    const inFlight = concurrent.beat(BEATS);
    await concurrent.beat(BEATS);
    expect(slowCalls).toBe(1);
    release();
    await inFlight;
    expect(await stored()).toHaveLength(2);

    const hung = (() => { hungCalls += 1; return new Promise(() => undefined); }) as unknown as typeof service;
    const capped = createRunnerHeartbeats({ service: hung, clock: time.clock, report, capMs: 20 });
    await expect(capped.beat(BEATS)).resolves.toBeUndefined();
    await capped.beat(BEATS);
    expect([report.mock.calls.length, hungCalls]).toEqual([2, 1]);
    time.advance(60_000);
    await capped.beat(BEATS);
    expect([hungCalls, followUpHeartbeatSeconds(60, 300_000), followUpHeartbeatSeconds(5, 300_000), followUpHeartbeatSeconds(5, 3_600_000)])
      .toEqual([2, 7200, 600, 7200]);

    const wrap = (result: object | Error) => {
      const beat = vi.fn(async () => undefined);
      const run = vi.fn(async () => { if (result instanceof Error) throw result; return result; });
      return { beat, runner: withHeartbeats({ run, close: () => "kept" }, { job: "delivery", heartbeats: { beat }, beats: BEATS }) };
    };
    const [ok, idle] = [wrap({ passes: 1, claimed: 2, sent: 2, errors: 0 }), wrap({ passes: 1, claimed: 0, sent: 0, errors: 0 })];
    const [threw, failed] = [wrap(new Error("database down")),
      wrap({ passes: 1, claimed: 3, sent: 0, retried: 0, blocked: 0, dead: 0, errors: 3 })];
    expect([await ok.runner.run(), ok.runner.close()]).toEqual([{ passes: 1, claimed: 2, sent: 2, errors: 0 }, "kept"]);
    expect(ok.beat).toHaveBeenCalledWith(BEATS);
    await idle.runner.run();
    await expect(threw.runner.run()).rejects.toThrow("database down");
    await failed.runner.run();
    expect([idle.beat.mock.calls.length, threw.beat.mock.calls.length, failed.beat.mock.calls.length]).toEqual([1, 0, 0]);
  });
});
