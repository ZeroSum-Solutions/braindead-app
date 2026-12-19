import { Pool, type PoolConfig } from "pg";

export interface PoolErrorSummary { readonly code: string | undefined; readonly message: string }
export interface RuntimePoolOptions {
  readonly connectionString: string; readonly max?: number; readonly connectionTimeoutMs?: number; readonly idleTimeoutMs?: number;
  readonly applicationName?: string; readonly ssl?: PoolConfig["ssl"];
  readonly onError: (summary: PoolErrorSummary) => void; readonly maxErrorReportsPerMinute?: number; readonly now?: () => number;
}
export const summarizePoolError = (error: unknown): PoolErrorSummary => ({
  code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined,
  message: (error instanceof Error ? error.message : String(error)).replace(/postgres(?:ql)?:\/\/\S+/gi, "[database-url]").slice(0, 200),
});
export function createRuntimePool(options: RuntimePoolOptions): Pool {
  const pool = new Pool({
    connectionString: options.connectionString, max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5000, idleTimeoutMillis: options.idleTimeoutMs ?? 10_000,
    ...(options.applicationName ? { application_name: options.applicationName } : {}),
    ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
  });
  const limit = options.maxErrorReportsPerMinute ?? 10, now = options.now ?? (() => Date.now());
  let windowStart = Number.NEGATIVE_INFINITY, reports = 0, suppressed = 0;
  pool.on("error", (error) => {
    const at = now();
    if (at - windowStart >= 60_000) {
      if (suppressed > 0) options.onError({ code: undefined, message: `${suppressed} more pool errors not shown` });
      windowStart = at; reports = 0; suppressed = 0;
    }
    if (reports >= limit) { suppressed += 1; return; }
    reports += 1; options.onError(summarizePoolError(error));
  });
  return pool;
}

const probes = new WeakMap<Pool, Promise<boolean>>();
async function raceFalse(p: Promise<boolean>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<false>((r) => { t = setTimeout(() => r(false), ms); })]); }
  finally { clearTimeout(t); }
}
export async function checkDatabase(pool: Pool, timeoutMs = 2000): Promise<boolean> {
  let probe = probes.get(pool);
  if (!probe) {
    probe = (async () => {
      const client = await pool.connect().catch(() => undefined);
      if (!client) return false;
      const ok = await raceFalse(client.query("SELECT 1").then(() => true, () => false), timeoutMs);
      client.release(ok ? undefined : new Error("Readiness probe failed"));
      return ok;
    })().finally(() => probes.delete(pool));
    probes.set(pool, probe);
  }
  return raceFalse(probe, timeoutMs);
}
