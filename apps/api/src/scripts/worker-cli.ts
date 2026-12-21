// Shared loop runner for long-lived Node worker CLI scripts (SIGINT/SIGTERM graceful drain).
import { randomUUID } from "node:crypto";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

export interface WorkerDeps { readonly clock: { now(): Date }; readonly generateId: () => string }

export async function runWorkerCli<E extends { readonly intervalMs: number }, S>(
  switchName: string, label: string, env: E | null,
  start: (env: E, deps: WorkerDeps) => Promise<{ run(): Promise<S>; close(): Promise<void> }> | {
    run(): Promise<S>; close(): Promise<void>;
  },
  shouldLog: (summary: S) => boolean,
): Promise<void> {
  if (env === null) { console.log(`${switchName} is off; nothing to run`); return; }
  const { run, close } = await start(env, { clock: { now: () => new Date() }, generateId: randomUUID });
  const stop = new AbortController();
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());
  while (!stop.signal.aborted) {
    try { const s = await run(); if (shouldLog(s)) console.log(`${label} run`, s); }
    catch (e) { console.error(`${label} run failed`, e); }
    await sleep(env.intervalMs, undefined, { signal: stop.signal }).catch(() => undefined);
  }
  await close();
}

export const runPoolRunner = <E extends { readonly intervalMs: number }, S>(
  switchName: string, label: string, env: E | null,
  start: (env: E, deps: WorkerDeps) => { runner: { run(): Promise<S> }; pool: { end(): Promise<void> } },
  shouldLog: (summary: S) => boolean,
) => runWorkerCli(switchName, label, env, (e, d) => {
  const { runner, pool } = start(e, d);
  return { run: () => runner.run(), close: () => pool.end() };
}, shouldLog);
