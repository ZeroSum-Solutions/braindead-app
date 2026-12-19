// Shared worker-only helpers for env parsing, pools, and pass loops. Never imported by the API.
import { parse } from "pg-connection-string";
import { z } from "zod";
import { asService, assertRuntimeLogin, createRuntimePool, createScopedDatabase } from "@zs/db";
import type { ScopedDatabase, Transaction } from "@zs/db";
import type { Pool } from "pg";
import { DELIVERY_CRON_BUDGET_LIMIT_MS, PLACEHOLDER_CRON_SECRET } from "../cron-common.js";
import { int, LOOPBACK, problems, switchSchema } from "../env-schema.js";

export type CronEnv<R> = { readonly runner: R | null; readonly cronSecret: string | null };
export type ClockDeps = { readonly clock: { now(): Date }; readonly generateId: () => string };
export const optPair = <T>(current: T, previous?: T) =>
  ({ current, ...(previous === undefined ? {} : { previous }) });
export const caCertSchema = z.string().includes("BEGIN CERTIFICATE").optional();
export const r2Fields = {
  R2_ENDPOINT: z.url({ protocol: /^https$/ }), R2_BUCKET: z.string().min(3).max(63),
  R2_ACCESS_KEY_ID: z.string().min(1), R2_SECRET_ACCESS_KEY: z.string().min(1),
};
type R2Raw = { R2_ENDPOINT: string; R2_BUCKET: string; R2_ACCESS_KEY_ID: string; R2_SECRET_ACCESS_KEY: string };
export const r2From = (d: R2Raw) => ({
  endpoint: d.R2_ENDPOINT, bucket: d.R2_BUCKET,
  accessKeyId: d.R2_ACCESS_KEY_ID, secretAccessKey: d.R2_SECRET_ACCESS_KEY,
});
export const workerBudget = (defaultInterval = 15_000) => ({
  budget: int(1_000, 600_000).default(20_000),
  interval: int(1_000, 3_600_000).default(defaultInterval),
});

const cronSecretSchema = z.string().min(32, "CRON_SECRET must be at least 32 characters")
  .refine((v) => v !== PLACEHOLDER_CRON_SECRET, "CRON_SECRET is still the .env.example placeholder").optional();
export const parseCronSecret = (value: string | undefined): string | null => {
  const cron = cronSecretSchema.safeParse(value);
  if (!cron.success) throw new Error(`Invalid environment: ${problems(cron.error)}`);
  return cron.data ?? null;
};

/** Off loopback, a DB URL requires DATABASE_CA_CERT and no query string (sslmode overrides pinned TLS). */
export function assertPinnedTls(name: string, url: string, caCert: string | undefined): boolean {
  let host: string;
  try { host = (parse(url).host ?? "").toLowerCase(); }
  catch { throw new Error(`Invalid environment: ${name} is not a valid connection string`); }
  const loopback = LOOPBACK.has(host);
  if (!loopback && caCert === undefined)
    throw new Error(`Invalid environment: DATABASE_CA_CERT is required when ${name} is not a loopback host`);
  if ((!loopback || caCert !== undefined) && url.includes("?"))
    throw new Error(`Invalid environment: ${name} must not carry a query string`);
  return loopback;
}

export function assertCronBudgetFits(varName: string, runner: { readonly budgetMs: number } | null): void {
  if (runner !== null && runner.budgetMs > DELIVERY_CRON_BUDGET_LIMIT_MS)
    throw new Error(
      `Invalid environment: ${varName} must be at most ${DELIVERY_CRON_BUDGET_LIMIT_MS} `
      + "for the cron function, which Vercel stops at 30 s",
    );
}

export const nonEmpty = (vars: Readonly<Record<string, string | undefined>>, name: string) =>
  vars[name] !== undefined && vars[name] !== "";
export const pickNonEmpty = (vars: Readonly<Record<string, string | undefined>>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((k) => nonEmpty(vars, k)).map((k) => [k, vars[k]]));

export function parseCronSwitch<S extends z.ZodRawShape, R>(
  env: Readonly<Record<string, string | undefined>>,
  switchVar: string, schema: z.ZodObject<S>,
  map: (data: z.infer<z.ZodObject<S>>, env: Readonly<Record<string, string | undefined>>) => R,
  opts?: { stripEmpty?: boolean },
): CronEnv<R> {
  const cronSecret = parseCronSecret(env.CRON_SECRET);
  const switched = switchSchema.safeParse(env[switchVar]);
  if (!switched.success) throw new Error(`Invalid environment: ${switchVar} must be on or off`);
  if (switched.data === "off") return { runner: null, cronSecret };
  const parsed = schema.safeParse(opts?.stripEmpty ? pickNonEmpty(env, Object.keys(schema.shape)) : env);
  if (!parsed.success) throw new Error(`Invalid environment: ${problems(parsed.error)}`);
  return { cronSecret, runner: map(parsed.data, env) };
}

export const serviceOf = (pool: Pool) => <T>(work: (tx: Transaction) => Promise<T>) => asService(pool, work);
const workerSsl = (ca?: string) => (ca === undefined ? {} : { ssl: { ca, rejectUnauthorized: true } });
const openWorkerPool = (url: string, ca: string | undefined, app: string, label: string, max = 2): Pool =>
  createRuntimePool({
    connectionString: url, max, applicationName: app, ...workerSsl(ca),
    onError: (s) => console.error(`${label} pool error`, s),
  });
export const openScopedDb = (pool: Pool): ScopedDatabase => createScopedDatabase(pool, {
  cancel: "none", onResetFailure: (e) => console.error("Session reset failed; connection discarded", e),
});

export function withSinglePool<T extends object>(
  env: { readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined },
  app: string, label: string, build: (pool: Pool) => T, max = 2,
): T & { pool: Pool } {
  const pool = openWorkerPool(env.serviceDatabaseUrl, env.databaseCaCert, app, label, max);
  try { return { ...build(pool), pool }; }
  catch (e) { void pool.end().catch(() => undefined); throw e; }
}

export async function withDualPools<T extends object>(
  env: { readonly runtimeDatabaseUrl: string; readonly serviceDatabaseUrl: string; readonly databaseCaCert: string | undefined },
  names: {
    readonly runtimeApp: string; readonly serviceApp: string; readonly label: string;
    readonly runtimeMax?: number; readonly serviceMax?: number;
  },
  build: (ctx: { runtimePool: Pool; servicePool: Pool; db: ScopedDatabase }) => T | Promise<T>,
): Promise<T & { servicePool: Pool; close(): Promise<void> }> {
  const runtimePool = openWorkerPool(
    env.runtimeDatabaseUrl, env.databaseCaCert, names.runtimeApp, names.label, names.runtimeMax ?? 2,
  );
  const servicePool = openWorkerPool(
    env.serviceDatabaseUrl, env.databaseCaCert, names.serviceApp, `${names.label} service`, names.serviceMax ?? 1,
  );
  const close = async () => { await Promise.all([runtimePool.end(), servicePool.end()]); };
  try {
    await assertRuntimeLogin(runtimePool);
    return { ...(await build({ runtimePool, servicePool, db: openScopedDb(runtimePool) })), servicePool, close };
  } catch (e) { await close(); throw e; }
}

/** Shared pass loop for claim-based workers (delivery, Activepieces). */
export async function runClaimPasses<O extends string, K extends string>(cfg: {
  readonly runOnce: (opts: { claimLimit: number }) => Promise<{
    ingested: number; claimed: number; results: readonly { outcome: O }[];
  }>;
  readonly clock: { now(): Date }; readonly budgetMs: number; readonly claimLimit: number;
  readonly estimateMs: number; readonly useLastPass?: boolean;
  readonly counts: Record<K, number>; readonly map: Partial<Record<O, K>>;
}): Promise<{ passes: number; ingested: number; claimed: number; budgetSpent: boolean } & Record<K, number>> {
  const started = cfg.clock.now().getTime();
  const totals = { passes: 0, ingested: 0, claimed: 0, budgetSpent: false, ...cfg.counts };
  let lastPassMs = 0;
  for (;;) {
    const passStarted = cfg.clock.now().getTime();
    const needed = cfg.useLastPass ? Math.max(cfg.estimateMs, lastPassMs) : cfg.estimateMs;
    if (passStarted - started + needed > cfg.budgetMs) { totals.budgetSpent = true; break; }
    const pass = await cfg.runOnce({ claimLimit: cfg.claimLimit });
    lastPassMs = cfg.clock.now().getTime() - passStarted;
    totals.passes += 1; totals.ingested += pass.ingested; totals.claimed += pass.claimed;
    for (const r of pass.results) {
      const k = cfg.map[r.outcome];
      if (k !== undefined) (totals as Record<string, number>)[k] = ((totals as Record<string, number>)[k] ?? 0) + 1;
    }
    if (pass.claimed < cfg.claimLimit) break;
  }
  return totals;
}
