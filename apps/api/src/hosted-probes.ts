import { randomBytes, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { DatabaseUnavailable, type ScopedDatabase, type Transaction } from "@zs/db";
import { withSavepoint } from "./script-utils.js";

export type PoolerMode = "transaction" | "session";
export type AbandonProbeStatus = "clean" | "contaminated" | "inconclusive";

const TRANSPORT_FLAG = "--expect-transport=";
const ABANDON_ROUNDS_FLAG = "--abandon-rounds=";
const MAX_ABANDON_ROUNDS = 200;
const MARKER = "zs-contamination-probe-";
const ABANDON_MARKER = "zs-abandon-probe-";
const ABANDON_LOCK_SPACE = 7_413_210;

export const poolerTransport = (port: string): { port: string; mode: PoolerMode | "unknown" } =>
  ({ port, mode: port === "6543" ? "transaction" : port === "5432" ? "session" : "unknown" });

export function hostedCheckArgs(argv: readonly string[]): { transport: PoolerMode; abandonRounds?: number } {
  const args: { transport: PoolerMode; abandonRounds?: number } = { transport: "transaction" };
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg.startsWith(TRANSPORT_FLAG)) {
      const value = arg.slice(TRANSPORT_FLAG.length);
      if (value !== "transaction" && value !== "session")
        throw new Error(`unsupported transport ${JSON.stringify(value)}: expected transaction (6543) or session (5432)`);
      args.transport = value;
    } else if (arg.startsWith(ABANDON_ROUNDS_FLAG)) {
      const value = arg.slice(ABANDON_ROUNDS_FLAG.length);
      const rounds = /^\d+$/.test(value) ? Number(value) : NaN;
      if (!(rounds >= 1 && rounds <= MAX_ABANDON_ROUNDS))
        throw new Error(`unsupported abandon rounds ${JSON.stringify(value)}: expected a whole number from 1 to ${MAX_ABANDON_ROUNDS}`);
      args.abandonRounds = rounds;
    } else throw new Error(`unknown argument ${arg}; only ${TRANSPORT_FLAG}transaction|session and ${ABANDON_ROUNDS_FLAG}N`);
  }
  return args;
}

export function transportGate(port: string, expected: PoolerMode): { ok: boolean; detail: Record<string, unknown> } {
  const actual = poolerTransport(port);
  if (actual.mode === "unknown")
    return {
      ok: false,
      detail: { ...actual, expected, error: `unsupported transport: port ${port} is neither Supavisor transaction (6543) nor session (5432) mode` },
    };
  if (actual.mode !== expected)
    return { ok: false, detail: { ...actual, expected, error: `runtime URL uses ${actual.mode} mode; the deployment uses ${expected} mode` } };
  return { ok: true, detail: { ...actual, expected } };
}

const attempt = (tx: Transaction, sql: string, values: unknown[] = []) =>
  withSavepoint(tx, "zs_probe_step", async () => { await tx.query(sql, values); return true; }, () => false);
const parallel = <T>(count: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: count }, (_, i) => fn(i)));
const leftoverLines = (counts: Record<string, number>, subject: string) =>
  Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${subject} saw leftover ${k} state`);
const sortedUnique = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => a - b);
const countBy = <T>(rows: readonly T[], pred: (r: T) => boolean) => rows.filter(pred).length;

interface Read {
  pid: number; custom: string | null; app: string; tenant: string | null;
  advisory: number; temp: number; cursors: number; listens: number;
}

export async function sessionContaminationProbe(
  db: ScopedDatabase, tenantId: string, options: { rounds?: number; dirtyPerRound?: number; readsPerRound?: number } = {},
) {
  const { rounds = 20, dirtyPerRound = 2, readsPerRound = 8 } = options;
  const dirtied = { committed: new Set<number>(), thrown: new Set<number>() };
  const applied = { advisory: 0, temp: 0, cursor: 0, listen: 0 };
  const unexpected: string[] = [], reads: Read[] = [], handoffs = { fromCommitted: 0, fromThrown: 0 };

  const dirty = async (throws: boolean) => {
    const marker = MARKER + randomBytes(6).toString("hex");
    const name = marker.replaceAll("-", "_"), probeError = new Error(marker);
    let pid = 0;
    try {
      await db.tenant(tenantId, async (tx) => {
        pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        await tx.query("SELECT set_config('zs.contamination_probe', $1, false)", [marker]);
        await tx.query(`SET application_name = '${marker}'`);
        if (await attempt(tx, "SELECT pg_advisory_lock(hashtext($1))", [marker])) applied.advisory += 1;
        if (await attempt(tx, `CREATE TEMP TABLE ${name} AS SELECT 1 AS probe`)) applied.temp += 1;
        if (await attempt(tx, `DECLARE ${name} CURSOR WITH HOLD FOR SELECT 1`)) applied.cursor += 1;
        if (await attempt(tx, `LISTEN ${name}`)) applied.listen += 1;
        if (throws) throw probeError;
      });
      if (throws) unexpected.push("a throwing transaction committed");
    } catch (error) { if (error !== probeError) unexpected.push(error instanceof Error ? error.message : String(error)); }
    if (pid) (throws ? dirtied.thrown : dirtied.committed).add(pid);
  };
  const read = () => db.tenant(tenantId, async (tx) => (await tx.query<Read>(
    `SELECT pg_backend_pid() AS pid, current_setting('zs.contamination_probe', true) AS custom,
            current_setting('application_name') AS app, current_setting('app.tenant_id', true) AS tenant,
            (SELECT count(*)::int FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()) AS advisory,
            (SELECT count(*)::int FROM pg_class WHERE relnamespace=pg_my_temp_schema()) AS temp,
            (SELECT count(*)::int FROM pg_cursors WHERE is_holdable) AS cursors,
            (SELECT count(*)::int FROM pg_listening_channels()) AS listens, pg_sleep(random() * 0.02)`)).rows[0]!);

  for (let round = 0; round < rounds; round += 1) {
    await parallel(dirtyPerRound, (i) => dirty(i % 2 === 1));
    const batch = await parallel(readsPerRound, read);
    for (const row of batch) {
      if (dirtied.committed.has(row.pid)) handoffs.fromCommitted += 1;
      if (dirtied.thrown.has(row.pid)) handoffs.fromThrown += 1;
    }
    reads.push(...batch);
  }
  const contaminated = {
    custom: countBy(reads, (r) => (r.custom ?? "").startsWith(MARKER)), app: countBy(reads, (r) => r.app.startsWith(MARKER)),
    advisory: countBy(reads, (r) => r.advisory > 0), temp: countBy(reads, (r) => r.temp > 0),
    cursor: countBy(reads, (r) => r.cursors > 0), listen: countBy(reads, (r) => r.listens > 0),
  };
  const wrongTenant = countBy(reads, (r) => r.tenant !== tenantId);
  const failures = [
    ...leftoverLines(contaminated, "reads"),
    ...(wrongTenant > 0 ? [`${wrongTenant} reads saw the wrong tenant`] : []),
    ...(handoffs.fromCommitted === 0 ? ["no handoff observed from a committed dirtying transaction"] : []),
    ...(handoffs.fromThrown === 0 ? ["no handoff observed from a throwing dirtying transaction"] : []),
    ...(unexpected.length > 0 ? [`${unexpected.length} dirtying transactions failed unexpectedly: ${unexpected.slice(0, 3).join("; ")}`] : []),
  ];
  return {
    ok: failures.length === 0,
    detail: {
      reads: reads.length, dirtied: { committed: rounds * Math.ceil(dirtyPerRound / 2), thrown: rounds * Math.floor(dirtyPerRound / 2) },
      applied, backends: { dirtied: new Set([...dirtied.committed, ...dirtied.thrown]).size, read: new Set(reads.map((r) => r.pid)).size },
      handoffs, contaminated, wrongTenant, failures,
    },
  };
}

export function rejectionCode(error: unknown): string {
  if (error instanceof DatabaseUnavailable) return error.reason;
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") return error.code;
  return error instanceof Error ? error.message : String(error);
}

export async function concurrentTenantProbe(
  db: ScopedDatabase, targets: readonly [{ tenantId: string; contacts: number }, { tenantId: string; contacts: number }],
  options: { transactions?: number } = {},
) {
  const { transactions = 200 } = options;
  const settled = await Promise.allSettled(Array.from({ length: transactions }, (_, index) => {
    const target = targets[index % 2]!;
    return db.tenant(target.tenantId, async (tx) => ({
      tenant: target.tenantId, expected: target.contacts,
      ...(await tx.query<{ setting: string; contacts: number; foreign: number }>(
        `SELECT current_setting('app.tenant_id') AS setting, (SELECT count(*)::int FROM crm_contacts) AS contacts,
                (SELECT count(*)::int FROM crm_contacts WHERE tenant_id <> $1) AS foreign, pg_sleep(random()*0.05)`,
        [target.tenantId])).rows[0]!,
    }));
  }));
  const rows = settled.flatMap((o) => (o.status === "fulfilled" ? [o.value] : []));
  const rejected: Record<string, number> = {};
  for (const o of settled) if (o.status === "rejected") { const c = rejectionCode(o.reason); rejected[c] = (rejected[c] ?? 0) + 1; }
  const bad = rows.filter((r) => r.setting !== r.tenant || r.foreign !== 0 || r.contacts !== r.expected);
  const failures = [
    ...Object.entries(rejected).map(([code, count]) => `${count} transactions rejected with ${code}`),
    ...(bad.length > 0 ? [`${bad.length} transactions saw another tenant's setting or rows`] : []),
  ];
  return { ok: failures.length === 0, detail: { total: transactions, fulfilled: rows.length, rejected, bad: bad.slice(0, 5), failures } };
}

interface AbandonRead { pid: number; custom: string | null; advisory: number; prepared: number }
interface Observation extends AbandonRead { lockedBy: number[] }

export async function abandonedTransactionProbe(
  db: ScopedDatabase, observer: { query: Pool["query"] }, tenantId: string,
  options: {
    rounds?: number; abandonedPerRound?: number; readsPerRound?: number; sleepMs?: number; abandonAfterMs?: number; settleMs?: number;
  } = {},
) {
  const { rounds = 10, abandonedPerRound = 4, readsPerRound = 12, sleepMs = 1000, abandonAfterMs = 100, settleMs = 5000 } = options;
  const abandonedPids = new Set<number>(), keys: number[] = [];
  const applied = { advisory: 0, prepared: 0, custom: 0 }, outcomes: Record<string, number> = {};
  const reads: AbandonRead[] = [], observations: Observation[] = [], reusedBy = { readers: 0, observer: 0 };
  const ownState = `pg_backend_pid() AS pid, current_setting('zs.abandon_probe', true) AS custom,
    (SELECT count(*)::int FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()) AS advisory,
    (SELECT count(*)::int FROM pg_prepared_statements WHERE name LIKE 'zs\\_abandon\\_probe\\_%') AS prepared`;

  const abandon = async () => {
    const marker = ABANDON_MARKER + randomBytes(6).toString("hex");
    const key = randomInt(1, 2 ** 31 - 1);
    keys.push(key);
    const controller = new AbortController();
    let pid = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await db.tenant(tenantId, async (tx) => {
      pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      if (await attempt(tx, "SELECT pg_advisory_lock($1::int, $2::int)", [ABANDON_LOCK_SPACE, key])) applied.advisory += 1;
      if (await attempt(tx, `PREPARE ${marker.replaceAll("-", "_")} AS SELECT 1`)) applied.prepared += 1;
      if (await attempt(tx, "SELECT set_config('zs.abandon_probe', $1, false)", [marker])) applied.custom += 1;
      const sleeping = tx.query("SELECT pg_sleep($1)", [sleepMs / 1000]);
      timer = setTimeout(() => controller.abort(), abandonAfterMs);
      await sleeping;
    }, { signal: controller.signal }).then(() => "completed", rejectionCode).finally(() => clearTimeout(timer));
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    if (pid) abandonedPids.add(pid);
  };
  const read = async () => {
    const row = await db.tenant(tenantId, async (tx) => (await tx.query<AbandonRead>(`SELECT ${ownState}, pg_sleep(random() * 0.02)`)).rows[0]!);
    if (abandonedPids.has(row.pid)) reusedBy.readers += 1;
    reads.push(row);
  };
  const observe = async () => {
    const row = (await observer.query<Observation>(
      `SELECT ${ownState}, ARRAY(SELECT l.pid FROM pg_locks l WHERE l.locktype='advisory' AND l.classid=$1::int::oid AND l.objsubid=2
        AND l.objid::bigint = ANY($2::bigint[]) ORDER BY l.pid) AS "lockedBy"`, [ABANDON_LOCK_SPACE, keys])).rows[0]!;
    if (abandonedPids.has(row.pid)) reusedBy.observer += 1;
    observations.push(row);
    return row.lockedBy;
  };

  for (let round = 0; round < rounds; round += 1) {
    await parallel(abandonedPerRound, abandon);
    await delay(Math.max(0, sleepMs - abandonAfterMs) + 100);
    await Promise.all([parallel(readsPerRound, read), observe()]);
  }
  let lockedBy = await observe();
  for (const giveUp = Date.now() + settleMs; lockedBy.length > 0 && Date.now() < giveUp; lockedBy = await observe()) await delay(100);

  const abandoned = outcomes.aborted ?? 0;
  const leftovers = (rows: readonly AbandonRead[]) => ({
    custom: countBy(rows, (r) => (r.custom ?? "").startsWith(ABANDON_MARKER)),
    advisory: countBy(rows, (r) => r.advisory > 0), prepared: countBy(rows, (r) => r.prepared > 0),
  });
  const contaminated = { readers: leftovers(reads), observer: leftovers(observations) };
  const reused = reusedBy.readers + reusedBy.observer;
  const contamination = [
    ...leftoverLines(contaminated.readers, "reads"), ...leftoverLines(contaminated.observer, "observer polls"),
    ...(lockedBy.length > 0 ? [`${lockedBy.length} probe advisory locks still held ${settleMs} ms later, by backends ${[...new Set(lockedBy)].join(", ")}`] : []),
  ];
  const problems = [
    ...(abandoned === 0 ? ["no transaction was abandoned in flight"] : []),
    ...Object.entries(outcomes).filter(([code]) => code !== "aborted").map(([code, count]) => `${count} transactions ended with ${code}, not aborted`),
    ...(reused === 0 ? ["no reader or observer poll ran on a backend abandoned before it"] : []),
  ];
  const status: AbandonProbeStatus = contamination.length > 0 ? "contaminated" : problems.length > 0 ? "inconclusive" : "clean";
  return {
    ok: status === "clean", status,
    detail: {
      status, rounds, abandoned, outcomes, reads: reads.length, observations: observations.length, applied,
      backends: {
        abandoned: sortedUnique(abandonedPids), read: sortedUnique(reads.map((r) => r.pid)),
        observed: sortedUnique(observations.map((r) => r.pid)),
      },
      reused, reusedBy, contaminated, lockedBy, failures: [...contamination, ...problems],
    },
  };
}

export function abandonGate(
  probe: { status: AbandonProbeStatus; detail: { rounds: number; reused: number; failures: readonly string[] } },
  transport: PoolerMode,
): { ok: boolean; verdict: string } {
  const toSession = "switch the runtime DATABASE_URL to session mode (port 5432) and run with -- --expect-transport=session";
  if (probe.status === "clean")
    return { ok: true, verdict: `clean: ${probe.detail.reused} readers or observer polls ran on abandoned backends and saw no leftover state` };
  if (probe.status === "contaminated")
    return { ok: false, verdict: `contaminated: an abandoned transaction's session state outlived it (${probe.detail.failures.join("; ")}); ${toSession}` };
  const noReuseOnly = probe.detail.reused === 0 && probe.detail.failures.length === 1;
  if (transport === "session" && noReuseOnly)
    return { ok: true, verdict: "inconclusive, accepted in session mode: no backend of an abandoned transaction was handed on" };
  return {
    ok: false,
    verdict: `inconclusive: ${probe.detail.failures.join("; ")}, so this run does not show that ${transport} mode is safe; `
      + (noReuseOnly ? `rerun with -- --abandon-rounds=N above ${probe.detail.rounds}, or ${toSession}`
        : `fix the probe run and rerun${transport === "transaction" ? `, or ${toSession}` : ""}`),
  };
}
