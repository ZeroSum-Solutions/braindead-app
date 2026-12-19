import { z } from "zod";
import { Client, type ClientConfig, type Pool, type PoolClient } from "pg";

export type Transaction = Pick<PoolClient, "query">;
export interface TransactionLimits {
  lockTimeoutMs?: number; statementTimeoutMs?: number; maxWaiting?: number;
  /** "backend" also sends pg_cancel_backend; only safe on direct/session connections, never poolers. */
  cancel?: "none" | "backend";
}
const limitsSchema = z.strictObject({
  lockTimeoutMs: z.number().int().positive().max(2147483647).default(5000),
  statementTimeoutMs: z.number().int().positive().max(2147483647).default(15000),
  maxWaiting: z.number().int().min(0).max(100000).default(50),
  cancel: z.enum(["none", "backend"]).default("none"),
});
export interface ScopedDatabaseOptions extends TransactionLimits { onResetFailure?: (error: unknown) => void }
type Limits = z.infer<typeof limitsSchema>;
export interface TransactionOptions { signal?: AbortSignal; remainingMs?: () => number; isolation?: "repeatable read" }
export interface ScopedDatabase {
  tenant<T>(tenantId: string, work: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>;
  platform?<T>(work: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>;
  withoutTenant<T>(work: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T>;
}
export class DatabaseUnavailable extends Error {
  constructor(readonly reason: "busy" | "connect" | "aborted" | "commit_unknown" | "in_progress", options?: { cause?: unknown }) {
    super(`Database unavailable (${reason})`, options); this.name = "DatabaseUnavailable";
  }
}

const CLEANUP_MS = 2000, DEADLINE_GRACE_MS = 100, MAX_CANCELS = 2, WORK_SP = "zs_work";
const WORK_DONE = `SET CONSTRAINTS ALL IMMEDIATE; RELEASE SAVEPOINT ${WORK_SP}`;
// Unprivileged LOGIN whose sole membership is authenticated.
const RUNTIME_LOGIN_CHECK = `SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
  AND pg_has_role(oid, 'authenticated', 'MEMBER')
  AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid AND m.roleid <> 'authenticated'::regrole)
  AND NOT pg_has_role(oid, 'service_role', 'MEMBER') AS safe FROM pg_roles r WHERE rolname=session_user`;
// Omit DEALLOCATE ALL so node-postgres's cached prepared statements survive.
const SESSION_RESET = "CLOSE ALL; SET SESSION AUTHORIZATION DEFAULT; RESET ALL; UNLISTEN *; "
  + "SELECT pg_catalog.pg_advisory_unlock_all(); DISCARD PLANS; DISCARD TEMP; DISCARD SEQUENCES";
// Transaction-pooler-safe cleanup inside the tx block (drops from_sql prepared statements only).
const IN_TX_CLEANUP = "CLOSE ALL; UNLISTEN *; DISCARD TEMP; DISCARD PLANS; DISCARD SEQUENCES; RESET ALL; RESET ROLE; "
  + "SET SESSION AUTHORIZATION DEFAULT; SELECT pg_catalog.pg_advisory_unlock_all(); "
  + "DO $$DECLARE s text; BEGIN FOR s IN SELECT name FROM pg_catalog.pg_prepared_statements WHERE from_sql "
  + "LOOP EXECUTE format('DEALLOCATE %I', s); END LOOP; END$$";

const sqlState = (e: unknown) => (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined);
const cancelsInFlight = new WeakMap<Pool, number>();
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`No answer within ${ms} ms`)), ms); })]); }
  finally { clearTimeout(t); }
}
async function checkout(pool: Pool, maxWaiting: number, signal?: AbortSignal): Promise<PoolClient> {
  if (signal?.aborted) throw new DatabaseUnavailable("aborted");
  const avail = pool.idleCount + Math.max(0, (pool.options.max ?? 10) - pool.totalCount);
  if (pool.waitingCount - avail >= maxWaiting) throw new DatabaseUnavailable("busy");
  const pending = pool.connect();
  if (!signal) return pending.catch((cause: unknown) => { throw new DatabaseUnavailable("connect", { cause }); });
  return new Promise<PoolClient>((resolve, reject) => {
    const onAbort = () => reject(new DatabaseUnavailable("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then((c) => { signal.removeEventListener("abort", onAbort); if (signal.aborted) c.release(); else resolve(c); },
      (cause: unknown) => { signal.removeEventListener("abort", onAbort); reject(new DatabaseUnavailable("connect", { cause })); });
  });
}
/** Copies pool options explicitly including non-enumerable `password`. */
export const cancelClientConfig = (pool: Pool): ClientConfig => ({
  ...pool.options, password: pool.options.password,
  connectionTimeoutMillis: CLEANUP_MS, query_timeout: CLEANUP_MS, application_name: "zs-cancel",
});
function cancelBackend(pool: Pool, pid: number | undefined): void {
  const n = cancelsInFlight.get(pool) ?? 0;
  if (!pid || n >= MAX_CANCELS) return;
  cancelsInFlight.set(pool, n + 1);
  const client = new Client(cancelClientConfig(pool));
  client.on("error", () => undefined);
  void client.connect().then(() => client.query("SELECT pg_cancel_backend($1)", [pid])).catch(() => undefined)
    .finally(() => { cancelsInFlight.set(pool, (cancelsInFlight.get(pool) ?? 1) - 1); void client.end().catch(() => undefined); });
}
function guarded(pool: Pool, client: PoolClient, cancel: Limits["cancel"], opts: TransactionOptions, state: { abandoned: boolean }) {
  const { signal, remainingMs } = opts;
  if (!signal && !remainingMs) return { tx: client as Transaction, commit: () => client.query("COMMIT") };
  const run = (outcome: "aborted" | "commit_unknown", ...args: unknown[]) => {
    const left = remainingMs ? remainingMs() : Number.POSITIVE_INFINITY;
    if (signal?.aborted || left <= 0) return Promise.reject(new DatabaseUnavailable("aborted"));
    const running = Promise.resolve((client.query as (...a: unknown[]) => unknown)(...args));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => { clearTimeout(timer); signal?.removeEventListener("abort", abandon); };
      const abandon = () => {
        settle(); state.abandoned = true;
        if (cancel === "backend") cancelBackend(pool, (client as PoolClient & { processID?: number }).processID);
        reject(new DatabaseUnavailable(outcome));
      };
      signal?.addEventListener("abort", abandon, { once: true });
      if (Number.isFinite(left)) timer = setTimeout(abandon, left + DEADLINE_GRACE_MS);
      running.then((v) => { settle(); resolve(v); }, (e: unknown) => { settle(); reject(e); });
    });
  };
  return { tx: { query: ((...a: unknown[]) => run("aborted", ...a)) as PoolClient["query"] }, commit: () => run("commit_unknown", "COMMIT") };
}
async function transaction<T>(
  pool: Pool, role: "authenticated" | "service_role", tenantId: string | null, work: (tx: Transaction) => Promise<T>,
  limits = limitsSchema.parse({}), opts: TransactionOptions = {}, onResetFailure?: (error: unknown) => void, platform = false,
): Promise<T> {
  const client = await checkout(pool, limits.maxWaiting, opts.signal);
  let lost: Error | undefined, discard = false, stage: "setup" | "work" | "cleanup" = "setup";
  const onLost = (error: Error) => { lost ??= error; }, listens = typeof client.on === "function";
  if (listens) client.on("error", onLost);
  const cutShort = new Set<string>(), state = { abandoned: false };
  const { tx, commit } = guarded(pool, client, limits.cancel, opts, state);
  const failed = (err: unknown) => { discard = true; onResetFailure?.(err); };
  const iso = opts.isolation === "repeatable read" ? "REPEATABLE READ" : "READ COMMITTED";
  try {
    const left = opts.remainingMs ? Math.max(1, Math.ceil(opts.remainingMs())) : Number.POSITIVE_INFINITY;
    if (left < limits.statementTimeoutMs) cutShort.add("57014");
    if (left < limits.lockTimeoutMs) cutShort.add("55P03");
    if (role === "authenticated") {
      const [, login] = (await tx.query(`BEGIN ISOLATION LEVEL ${iso}; ${RUNTIME_LOGIN_CHECK}`)) as unknown as [unknown, { rows: { safe: boolean }[] }];
      if (!login.rows[0]?.safe) throw new Error("Runtime pool requires an unprivileged LOGIN member of authenticated only");
    } else await tx.query(`BEGIN ISOLATION LEVEL ${iso}`);
    await tx.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true),"
      + "set_config('role',$3,true),set_config('app.tenant_id',$4,true),set_config('app.platform',$5,true)",
    [`${Math.min(limits.lockTimeoutMs, left)}ms`, `${Math.min(limits.statementTimeoutMs, left)}ms`, role, tenantId ?? "", platform ? "on" : ""]);
    await tx.query(`SAVEPOINT ${WORK_SP}`); stage = "work";
    const result = await work(tx);
    await tx.query(`${WORK_DONE}; ${IN_TX_CLEANUP}`); stage = "cleanup";
    await commit();
    return result;
  } catch (error) {
    if (state.abandoned) { discard = true; if (stage !== "setup") onResetFailure?.(error); }
    else {
      if (stage === "cleanup") failed(error);
      if (stage === "work" && !lost) {
        try { await within(client.query(`ROLLBACK TO SAVEPOINT ${WORK_SP}`), CLEANUP_MS); await within(client.query(IN_TX_CLEANUP), CLEANUP_MS); }
        catch (cleanupErr) { failed(cleanupErr); }
      }
      if (lost || !(await within(client.query("ROLLBACK"), CLEANUP_MS).then(() => true, () => false))) discard = true;
    }
    if (lost && !(error instanceof DatabaseUnavailable))
      throw new DatabaseUnavailable(stage === "cleanup" ? "commit_unknown" : "connect", { cause: sqlState(error) ? error : lost });
    if (cutShort.has(sqlState(error) ?? "")) throw new DatabaseUnavailable("aborted", { cause: error });
    throw error;
  } finally {
    if (!discard && lost === undefined) try { await within(client.query(SESSION_RESET), CLEANUP_MS); } catch (err) { failed(err); }
    if (listens) client.removeListener("error", onLost);
    client.release(discard || lost !== undefined);
  }
}
export function createScopedDatabase(pool: Pool, options: ScopedDatabaseOptions = {}): ScopedDatabase {
  const { onResetFailure, ...limitOptions } = options, limits = limitsSchema.parse(limitOptions);
  const run = <T>(t: string | null, w: (tx: Transaction) => Promise<T>, o: TransactionOptions = {}, p = false) =>
    transaction(pool, "authenticated", t, w, limits, o, onResetFailure, p);
  return {
    tenant: (t, w, o) => run(z.uuid().parse(t), w, o),
    platform: (w, o) => run(null, w, o, true),
    withoutTenant: (w, o) => run(null, w, o),
  };
}
export const asService = <T>(pool: Pool, work: (tx: Transaction) => Promise<T>) => transaction(pool, "service_role", null, work);
