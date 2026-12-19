// Guards Vercel cron entries by building on the first authorised request so startup errors raise cron alerts.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import process from "node:process";
import { getRequestListener } from "@hono/node-server";
import { isUsableDbTarget } from "./env-schema.js";
import type { Pool } from "pg";
import { apiErrorBody } from "@zs/core";
import { asService, createRuntimePool } from "@zs/db";
import { PLACEHOLDER_CRON_SECRET } from "./cron-common.js";
import { createOpsAlertMailer } from "./cron-alert-mail.js";
import {
  ANSWER_RESERVE_MS, boundedService, createCronAlerts, createCronAlertsOnPool, describeCronError,
  FUNCTION_MS, startCronRun, withTimeout, type CronAlerts, type CronRun,
} from "./cron-alerts.js";

type Env = Readonly<Record<string, string | undefined>>;
export type CronHandler = (request: Request) => Response | Promise<Response>;
export interface CronEntry { readonly fetch: CronHandler; readonly disabled?: boolean }
export interface StartupAlerts {
  record(failure: { readonly job: string; readonly error: CronStartupFailed; readonly run: CronRun }): Promise<void>;
  closeStartup(job: string, run: CronRun): Promise<void>;
}
export class CronStartupFailed extends Error {
  constructor(job: string, cause: unknown) {
    super(`${job} failed to start: ${describeCronError(cause).replace(/^Error: /, "")}`);
    this.name = "CronStartupFailed";
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();
export const secretEqual = (actual: string, expected: string): boolean => timingSafeEqual(digest(actual), digest(expected));

const millisLeft = (run: CronRun) => FUNCTION_MS - ANSWER_RESERVE_MS - (performance.now() - run.startedMonotonicMs);
const settleWithin = (ms: number, work: Promise<unknown>) => withTimeout(ms, work, "wait timed out").catch(() => undefined);
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const answer = (status: number, code: Parameters<typeof apiErrorBody>[0], message: string) =>
  new Response(JSON.stringify(apiErrorBody(code, message)), { status, headers: JSON_HEADERS });
const usableSecret = (s: string) => s.length >= 32 && s !== PLACEHOLDER_CRON_SECRET;

function serviceTarget(env: Env, variable: string): { connectionString: string; ssl?: { ca: string; rejectUnauthorized: true } } | null {
  const url = env[variable], ca = env.DATABASE_CA_CERT;
  if (!url || !isUsableDbTarget(url, ca)) return null;
  return { connectionString: url, ...(ca === undefined ? {} : { ssl: { ca, rejectUnauthorized: true as const } }) };
}

export function createStartupAlerts(deps: {
  readonly env: Env; readonly clock: { now(): Date }; readonly databaseUrlVariable: string;
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>; readonly report?: (message: string) => void;
}): StartupAlerts & { dispose(): Promise<void> } {
  const log = (msg: string, detail?: unknown) => {
    try { (deps.report ?? ((m: string) => console.error(m)))(detail === undefined ? msg : `${msg}: ${describeCronError(detail)}`); } catch { /* last resort */ }
  };
  const mailer = createOpsAlertMailer({ env: deps.env, ...(deps.fetch ? { fetch: deps.fetch } : {}), report: log });
  let pool: Pool | null = null, running: Promise<void> | null = null;
  const servicePool = (target: NonNullable<ReturnType<typeof serviceTarget>>) => (pool ??= createRuntimePool({
    ...target, max: 2, connectionTimeoutMs: 2_500, applicationName: "zs-cron-startup",
    onError: (s) => log("Startup alert pool error", `${s.code ?? ""} ${s.message}`),
  }));

  async function recordOnce(job: string, error: CronStartupFailed, run: CronRun) {
    const target = serviceTarget(deps.env, deps.databaseUrlVariable);
    let persisted = false;
    if (target === null) log(`Startup alert for ${job} has no usable ${deps.databaseUrlVariable}: the row is not written`);
    else await createCronAlerts({
      service: (work) => asService(servicePool(target), work), clock: deps.clock, notify: mailer,
      onPersisted: () => { persisted = true; }, report: log,
    }).failed(job, error, run);
    if (persisted) return;
    const left = millisLeft(run);
    if (left < 600) return log(`Startup alert for ${job}: no time left for the email`);
    const hour = new Date(Math.floor(deps.clock.now().getTime() / 3_600_000) * 3_600_000).toISOString();
    await mailer({ job, openedAt: hour, failureCount: 1, error: describeCronError(error), unrecorded: true }, { timeoutMs: Math.min(3_000, left - 300) });
  }

  return {
    record({ job, error, run }) {
      if (running !== null) return running;
      return (running = (async () => {
        try { await recordOnce(job, error, run); } catch (p) { log(`Startup alert for ${job} not raised`, p); }
      })().finally(() => { running = null; }));
    },
    async closeStartup(job, run) {
      try {
        const target = serviceTarget(deps.env, deps.databaseUrlVariable);
        const ms = Math.min(3_000, millisLeft(run) - 300);
        if (target === null || ms < 400) return;
        await boundedService((work) => asService(servicePool(target), work), ms, (tx) => tx.query(
          "UPDATE cron_alerts SET resolved_at = clock_timestamp() WHERE job = $1 AND resolved_at IS NULL AND last_error LIKE 'CronStartupFailed:%'",
          [job]), "closing the startup alert timed out");
      } catch (p) { log(`Startup alert for ${job} not closed`, p); }
    },
    async dispose() { const held = pool; pool = null; if (held) await held.end().catch(() => undefined); },
  };
}

export function guardCronEntry(options: {
  readonly job: string; readonly cronPath: string; readonly env: Env; readonly clock: { now(): Date };
  readonly build: () => CronEntry | Promise<CronEntry>; readonly startupAlerts: StartupAlerts;
  readonly otherPaths?: "build" | "not-found"; readonly buildTimeoutMs?: number; readonly report?: (message: string) => void;
}): CronHandler {
  const { job, cronPath, env, buildTimeoutMs = 8_000 } = options;
  const report = options.report ?? ((msg: string) => console.error(msg));
  const fail503 = () => answer(503, "Unavailable", `${job} failed to start`);
  const notFound = () => answer(404, "NotFound", "Route not found");
  let entry: CronEntry | null = null, building: Promise<CronEntry> | null = null;
  let recording: Promise<void> | null = null, failedAtMs: number | null = null, closePending = false;
  const recordedFailures = new WeakSet<object>();

  const ensureBuild = () => {
    if (building !== null) return building;
    const attempt = (async () => options.build())();
    building = attempt;
    attempt.then(
      (built) => { entry = built; closePending = built.disabled === true; if (building === attempt) building = null; },
      () => { failedAtMs = performance.now(); if (building === attempt) building = null; },
    );
    return attempt;
  };
  const awaitBuild = (run: CronRun) => {
    const ms = Math.min(buildTimeoutMs, millisLeft(run) - 4_000);
    return withTimeout(ms, ensureBuild(), `build timed out after ${Math.max(0, Math.floor(ms))} ms`);
  };

  async function startupFailed(problem: unknown, run: CronRun): Promise<Response> {
    const error = new CronStartupFailed(job, problem);
    report(`Cron ${job} failed to start: ${describeCronError(error)}`);
    const isObj = typeof problem === "object" && problem !== null;
    const first = !isObj || !recordedFailures.has(problem);
    if (isObj) recordedFailures.add(problem);
    if (recording === null && first) {
      const current = (async () => options.startupAlerts.record({ job, error, run }))()
        .catch((f: unknown) => report(`Startup alert for ${job} not raised: ${describeCronError(f)}`))
        .finally(() => { if (recording === current) recording = null; });
      recording = current;
    }
    if (recording !== null) await settleWithin(millisLeft(run) - 200, recording);
    return fail503();
  }

  async function authorisedCall(request: Request): Promise<Response> {
    const secret = env.CRON_SECRET;
    if (!secret) return notFound();
    if (!usableSecret(secret) || !secretEqual(request.headers.get("authorization") ?? "", `Bearer ${secret}`))
      return answer(401, "Unauthorized", "Invalid cron credentials");
    const run = startCronRun(options.clock);
    if (entry === null) {
      if (recording !== null) await settleWithin(millisLeft(run) - 4_000, recording);
      if (entry === null) { try { await awaitBuild(run); } catch (p) { return startupFailed(p, run); } }
    }
    const ready = entry as CronEntry | null;
    if (ready === null) return fail503();
    if (closePending) { closePending = false; await options.startupAlerts.closeStartup(job, run); }
    return ready.fetch(request);
  }

  return async (request) => {
    let path: string | null = null;
    try { path = new URL(request.url).pathname; } catch { /* unreadable URL */ }
    const isCron = request.method === "GET" && path === cronPath;
    if (isCron && (entry === null || closePending)) return authorisedCall(request);
    if (entry !== null) return entry.fetch(request);
    if (isCron || options.otherPaths !== "build") return notFound();
    if (failedAtMs !== null && performance.now() - failedAtMs < 10_000) return fail503();
    try { return (await awaitBuild(startCronRun(options.clock))).fetch(request); } catch { return fail503(); }
  };
}

export function serveCronEntry(spec: {
  readonly job: string; readonly cronPath: string; readonly databaseUrlVariable: string;
  readonly otherPaths?: "build" | "not-found"; readonly build: (clock: { now(): Date }) => CronEntry | Promise<CronEntry>;
}) {
  const clock = { now: () => new Date() };
  return getRequestListener(guardCronEntry({
    job: spec.job, cronPath: spec.cronPath, env: process.env, clock,
    ...(spec.otherPaths ? { otherPaths: spec.otherPaths } : {}),
    startupAlerts: createStartupAlerts({ env: process.env, clock, databaseUrlVariable: spec.databaseUrlVariable }),
    build: () => spec.build(clock),
  }));
}

export function vercelCronEntry<
  TEnv extends { readonly cronSecret: string | null; readonly runner: TRunner | null }, TRunner, TStarted extends { readonly runner: unknown },
>(spec: {
  readonly job: string; readonly cronPath: string; readonly databaseUrlVariable: string;
  readonly parseEnv: (env: Env) => TEnv; readonly assertFits?: (runner: TRunner | null) => void;
  readonly start: (runner: TRunner, deps: { clock: { now(): Date }; generateId: () => string }) => TStarted | Promise<TStarted>;
  readonly poolOf: (started: TStarted) => Pool;
  readonly routes: (input: {
    cronSecret: string | null; runner: TStarted["runner"] | null; alerts?: CronAlerts; onError: (error: unknown) => void;
  }) => { fetch: CronHandler };
  readonly errorLabel: string;
}) {
  return serveCronEntry({
    job: spec.job, cronPath: spec.cronPath, databaseUrlVariable: spec.databaseUrlVariable,
    build: async (clock) => {
      const env = spec.parseEnv(process.env);
      spec.assertFits?.(env.runner);
      const started = env.runner === null ? null : await spec.start(env.runner, { clock, generateId: randomUUID });
      const runner = started?.runner ?? null;
      return {
        fetch: spec.routes({
          cronSecret: env.cronSecret, runner,
          ...(started === null ? {} : { alerts: createCronAlertsOnPool(spec.poolOf(started), clock, process.env) }),
          onError: (error) => console.error(spec.errorLabel, error),
        }).fetch,
        disabled: runner === null,
      };
    },
  });
}
