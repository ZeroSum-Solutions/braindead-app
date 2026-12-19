// Loopback recovery proof: restores one db:hosted-backup archive into a throwaway zs_restore_proof_* DB.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { Pool, type QueryResultRow } from "pg";
import { assertLocalDatabaseUrl, assertRuntimeLogin, createScopedDatabase, type Transaction } from "@zs/db";
import { readBackupManifest, type LedgerEntry } from "./hosted-backup.js";
import { PROJECT_REF, redactSecrets, refuser } from "./hosted.js";
import { majorOf, resolvePgTool } from "./pg-tools.js";
import { assertPgArchive, sameLedger, withSavepoint } from "./script-utils.js";

export type RunTool = (file: string, args: string[], env: Record<string, string>) => Promise<{
  code: number; stdout: string; stderr: string;
}>;
export interface CheckResult { name: string; ok: boolean; detail: unknown }
export interface ArchiveFacts {
  readonly ledger: readonly LedgerEntry[]; readonly rows: ReadonlyMap<string, number>; readonly policies: number;
}
export interface RestoreProofOptions {
  readonly archivePath: string; readonly expectedProjectRef: string; readonly adminUrl: string;
  readonly clock: { now(): Date }; readonly pgRestore?: string | undefined; readonly searchPath?: string | undefined;
  readonly keep?: boolean; readonly allowSharedCluster?: boolean; readonly run?: RunTool;
}
export interface RestoreProofReport {
  ok: boolean; archive: string; bytes: number; sha256: string;
  manifest: { projectRef: string; createdAt: string; ledger: number };
  database: string; roles: { referenced: string[]; created: string[] };
  restore: { tool: string; exitCode: number; stderr: string };
  checks: CheckResult[]; dropped: boolean; cleanupError: string | null;
}

const refuseRun: (reason: string) => never = refuser("run");
const refuseRestore: (reason: string) => never = refuser("restore");
const defaultRun: RunTool = async (file, args, env) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(file, args, { env, encoding: "utf8", maxBuffer: 512 << 20 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const f = error as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    return { code: typeof f.code === "number" ? f.code : 1, stdout: f.stdout ?? "", stderr: f.stderr ?? f.message ?? "" };
  }
};
const ROW_DATA_LINE = /^\s*(?:DETAIL:|CONTEXT:)|Failing row contains|^\s*Command was: INSERT/i;
export const scrubOutput = (text: string): string =>
  redactSecrets(text.split("\n").filter((l) => !ROW_DATA_LINE.test(l)).join("\n"));
const describe = (error: unknown) => scrubOutput(error instanceof Error ? error.message : String(error));
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const qualified = (table: string) => table.split(".").map(ident).join(".");
const qRows = <T extends QueryResultRow>(p: Pool, sql: string, params?: unknown[]) => p.query<T>(sql, params).then((r) => r.rows);
const qOne = <T extends QueryResultRow>(p: Pool, sql: string, params?: unknown[]) => qRows<T>(p, sql, params).then((r) => r[0]);
const BUILT_IN = new Set(["public", "current_user", "session_user", "current_role", "pg_database_owner"]);
const roleList = (text: string) => text.split(",").map((s) => s.trim().replaceAll('"', ""))
  .filter((s) => s.length > 0 && !BUILT_IN.has(s.toLowerCase()) && !s.startsWith("pg_"));
const ROLE_PATTERNS = [
  /^ALTER [A-Z ]+ .* OWNER TO ([^;]+);$/gm, /^GRANT .* TO ([^;]+?)(?: WITH GRANT OPTION| WITH ADMIN OPTION)?;$/gm,
  /^REVOKE .* FROM ([^;]+);$/gm, /^ALTER DEFAULT PRIVILEGES FOR ROLE ([^ ]+) /gm,
  /^CREATE POLICY .*? TO ((?:"[^"]+"|[a-z_][a-z0-9_]*)(?:, (?:"[^"]+"|[a-z_][a-z0-9_]*))*)(?: USING| WITH CHECK|;|$)/gm,
];
export function countCopyRows(dataSql: string): Map<string, number> {
  const counts = new Map<string, number>();
  let current: string | null = null;
  for (const line of dataSql.split("\n")) {
    if (current === null) {
      const m = /^COPY ((?:"[^"]+"|[a-z_][a-z0-9_$]*)\.(?:"[^"]+"|[a-z_][a-z0-9_$]*)) (?:\(.*\) )?FROM stdin;$/.exec(line);
      if (m) { current = m[1]!.replaceAll('"', ""); counts.set(current, 0); }
    } else if (line === "\\.") current = null;
    else counts.set(current, counts.get(current)! + 1);
  }
  if (current !== null) throw new Error(`The data dump ends inside the COPY block of ${current}`);
  return counts;
}
export function referencedRoles(schemaSql: string): string[] {
  const roles = new Set<string>();
  for (const re of ROLE_PATTERNS) for (const m of schemaSql.matchAll(re)) for (const r of roleList(m[1]!)) roles.add(r);
  return [...roles].sort();
}
export const archiveDumpMajor = (sql: string): number | null => majorOf(sql, /^-- Dumped by pg_dump version (\d+)/m);
export const countPolicies = (schemaSql: string) => (schemaSql.match(/^CREATE POLICY /gm) ?? []).length;

type ProbeOut = Record<"ownVisible" | "foreignVisible" | "foreignWrites" | "foreignDeletes", Record<string, number | string>>;
const REFUSED = "refused 42501";
class RolledBack extends Error { constructor(readonly out: ProbeOut) { super("restore proof probe rolled back"); } }

export async function checkRestoredDatabase(
  admin: Pool, runtime: Pool, archive: ArchiveFacts, now: () => number = Date.now,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = async (name: string, run: () => Promise<{ ok: boolean; detail?: unknown }>) => {
    try { const { ok, detail } = await run(); results.push({ name, ok, detail: detail ?? null }); }
    catch (error) { results.push({ name, ok: false, detail: `threw: ${describe(error)}` }); }
  };

  await check("restored migration ledger equals the manifest's", async () => {
    const restored = await qRows<LedgerEntry>(admin, "SELECT name, checksum FROM zs_internal.schema_migrations ORDER BY name");
    return {
      ok: archive.ledger.length > 0 && sameLedger(restored, archive.ledger),
      detail: { manifest: archive.ledger.length, restored: restored.length },
    };
  });
  await check("every table holds exactly the rows the archive carries", async () => {
    const tables = (await qRows<{ table: string }>(admin,
      `SELECT n.nspname || '.' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'zs_internal') AND c.relkind = 'r' ORDER BY 1`)).map((r) => r.table);
    const mismatches: { table: string; archive: number | null; restored: number | null }[] = [];
    let rows = 0;
    for (const table of tables) {
      const restored = (await qOne<{ n: number }>(admin, `SELECT count(*)::int AS n FROM ONLY ${qualified(table)}`))!.n;
      rows += restored;
      const expected = archive.rows.get(table);
      if (expected !== restored) mismatches.push({ table, archive: expected ?? null, restored });
    }
    for (const [table, count] of archive.rows)
      if (!tables.includes(table) && table.split(".")[0] !== "extensions") mismatches.push({ table, archive: count, restored: null });
    return { ok: mismatches.length === 0 && tables.length > 0, detail: { tables: tables.length, rows, mismatches } };
  });

  const tenantTables = (await qRows<{ name: string }>(admin,
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
     ORDER BY 1`)).map((r) => r.name);

  await check("every tenant table enables and forces RLS and has a policy; every archived policy is restored", async () => {
    const rows = await qRows<{ name: string; owner: string; rls: boolean; forced: boolean; policies: number }>(admin,
      `SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) ORDER BY 1`, [tenantTables]);
    const restoredPolicies = (await qOne<{ n: number }>(admin,
      `SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
        WHERE c.relnamespace IN ('public'::regnamespace, coalesce(to_regnamespace('zs_internal'), 'public'::regnamespace))`))!.n;
    const failing = rows.filter((r) => !r.rls || !r.forced || r.policies === 0);
    return {
      ok: rows.length === tenantTables.length && rows.length > 0 && failing.length === 0 && restoredPolicies === archive.policies,
      detail: {
        tenantTables: rows.length, owners: [...new Set(rows.map((r) => r.owner))], failing,
        policies: { archive: archive.policies, restored: restoredPolicies },
      },
    };
  });
  await check("runtime login is unprivileged, a member of authenticated only, and reaches the tenant tables", async () => {
    await assertRuntimeLogin(runtime);
    const row = (await qOne<{ member_of: string[]; usage: boolean; readable: number }>(runtime,
      `SELECT array(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
         WHERE m.member = r.oid ORDER BY 1) AS member_of,
         has_schema_privilege('authenticated', 'public', 'USAGE') AS usage,
         (SELECT count(*)::int FROM unnest($1::text[]) t
           WHERE has_table_privilege('authenticated', 'public.' || quote_ident(t), 'SELECT')) AS readable
       FROM pg_roles r WHERE r.rolname = session_user`, [tenantTables]))!;
    return {
      ok: JSON.stringify(row.member_of) === '["authenticated"]' && row.usage && row.readable > 0,
      detail: { ...row, tenantTables: tenantTables.length },
    };
  });

  const perTenant = new Map<string, Map<string, number>>();
  for (const table of tenantTables) {
    for (const row of await qRows<{ tenant_id: string; n: number }>(admin,
      `SELECT tenant_id::text, count(*)::int AS n FROM public.${ident(table)} WHERE tenant_id IS NOT NULL GROUP BY 1`)) {
      let counts = perTenant.get(row.tenant_id);
      if (!counts) perTenant.set(row.tenant_id, (counts = new Map()));
      counts.set(table, row.n);
    }
  }
  const ranked = [...perTenant.entries()]
    .map(([id, ts]) => ({ id, rows: [...ts.values()].reduce((a, b) => a + b, 0) })).sort((a, b) => b.rows - a.rows);
  const [tenantA, tenantB] = [ranked[0]?.id ?? randomUUID(), ranked[1]?.id ?? randomUUID()];
  const owned = (tenant: string, table: string) => perTenant.get(tenant)?.get(table) ?? 0;
  const db = createScopedDatabase(runtime);
  const probe = async (self: string | null, other: string): Promise<ProbeOut> => {
    const work = async (tx: Transaction): Promise<never> => {
      const out: ProbeOut = { ownVisible: {}, foreignVisible: {}, foreignWrites: {}, foreignDeletes: {} };
      const attempt = (sql: string, params: unknown[]) => withSavepoint(tx, "restore_probe",
        async () => { const r = await tx.query<{ n?: number }>(sql, params); return r.rows[0]?.n ?? r.rowCount ?? 0; },
        (error) => { const c = (error as { code?: string }).code ?? "?"; return c === "42501" ? REFUSED : `error ${c}`; });
      for (const table of tenantTables) {
        const t = `public.${ident(table)}`;
        if (self !== null) out.ownVisible[table] = await attempt(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [self]);
        out.foreignVisible[table] = await attempt(
          self === null ? `SELECT count(*)::int AS n FROM ${t}` : `SELECT count(*)::int AS n FROM ${t} WHERE tenant_id IS DISTINCT FROM $1`,
          self === null ? [] : [self],
        );
        if (owned(other, table) > 0) {
          out.foreignWrites[table] = await attempt(`UPDATE ${t} SET tenant_id = tenant_id WHERE tenant_id = $1`, [other]);
          out.foreignDeletes[table] = await attempt(`DELETE FROM ${t} WHERE tenant_id = $1`, [other]);
        }
      }
      throw new RolledBack(out);
    };
    try { await (self === null ? db.withoutTenant(work) : db.tenant(self, work)); }
    catch (error) { if (error instanceof RolledBack) return error.out; throw error; }
    throw new Error("the probe transaction did not roll back");
  };
  const okDenial = (v: number | string) => v === 0 || v === REFUSED;
  const allDenied = (o: ProbeOut) => [o.foreignVisible, o.foreignWrites, o.foreignDeletes].every((m) => Object.values(m).every(okDenial));
  const leaks = (m: Record<string, number | string>) => Object.entries(m).filter(([, v]) => !okDenial(v));

  await check("two-tenant denial under the runtime role: neither tenant reads or updates the other's rows, no tenant reads nothing", async () => {
    const started = now();
    const [a, b, none] = [await probe(tenantA, tenantB), await probe(tenantB, tenantA), await probe(null, tenantA)];
    const ownStats = (t: string, v: Record<string, number | string>) => {
      const entries = Object.entries(v).filter(([tbl]) => owned(t, tbl) > 0);
      return {
        ownTablesReadInFull: entries.filter(([tbl, val]) => val === owned(t, tbl)).length,
        ownNotReadInFull: entries.filter(([tbl, val]) => val !== owned(t, tbl))
          .map(([table, visible]) => ({ table, owned: owned(t, table), visible })),
      };
    };
    const [aOwn, bOwn] = [ownStats(tenantA, a.ownVisible), ownStats(tenantB, b.ownVisible)];
    const unproven = tenantTables.filter((t) => owned(tenantA, t) === 0 && owned(tenantB, t) === 0);
    return {
      ok: [a, b, none].every(allDenied) && aOwn.ownTablesReadInFull > 0 && (ranked.length < 2 || bOwn.ownTablesReadInFull > 0),
      detail: {
        tenantA: { id: tenantA, rows: ranked[0]?.rows ?? 0, ...aOwn },
        tenantB: { id: tenantB, rows: ranked[1]?.rows ?? 0, ...bOwn, synthetic: ranked.length < 2 },
        tablesProbed: tenantTables.length, unproven: { tables: unproven.length, names: unproven },
        foreignWriteProbes: Object.keys(a.foreignWrites).length + Object.keys(b.foreignWrites).length,
        foreignDeleteProbes: Object.keys(a.foreignDeletes).length + Object.keys(b.foreignDeletes).length,
        leaks: {
          aSeesOthers: leaks(a.foreignVisible), bSeesOthers: leaks(b.foreignVisible), noTenantSees: leaks(none.foreignVisible),
          aUpdatesB: leaks(a.foreignWrites), bUpdatesA: leaks(b.foreignWrites), noTenantUpdates: leaks(none.foreignWrites),
          aDeletesB: leaks(a.foreignDeletes), bDeletesA: leaks(b.foreignDeletes), noTenantDeletes: leaks(none.foreignDeletes),
        },
        ms: now() - started,
      },
    };
  });
  return results;
}

export async function restoreProof(options: RestoreProofOptions): Promise<RestoreProofReport> {
  const target = assertLocalDatabaseUrl(options.adminUrl);
  if (target.database !== "postgres") refuseRun("the admin URL must name the cluster's postgres database");
  if (!PROJECT_REF.test(options.expectedProjectRef))
    refuseRestore("pass the project ref the archive was taken from (ZS_TARGET_REF or --project-ref)");
  const run = options.run ?? defaultRun;
  const tool = options.pgRestore ?? resolvePgTool("pg_restore");
  const toolEnv = options.searchPath === undefined ? {} : { PATH: options.searchPath };
  const scratch = await mkdtemp(join(tmpdir(), "zs-restore-proof-"));
  const poolErrors: string[] = [];
  const withPool = async <T>(connectionString: string, max: number, work: (pool: Pool) => Promise<T>): Promise<T> => {
    const pool = new Pool({ connectionString, max });
    pool.on("error", (error: Error & { code?: string }) => { if (error.code !== "57P01") poolErrors.push(describe(error)); });
    try { return await work(pool); } finally { await pool.end(); }
  };
  try {
    const archivePath = join(scratch, basename(options.archivePath));
    await copyFile(options.archivePath, archivePath);
    const bytes = await readFile(archivePath);
    assertPgArchive(bytes, refuseRestore, "not a pg_dump -Fc archive");
    const manifest = await readBackupManifest(options.archivePath, bytes);
    if (manifest.projectRef !== options.expectedProjectRef)
      refuseRestore(`the backup was taken from project ${manifest.projectRef}, not ${options.expectedProjectRef}`);
    const readSql = async (args: string[]) => {
      const r = await run(tool, [...args, archivePath], toolEnv);
      if (r.code !== 0) throw new Error(`pg_restore ${args.join(" ")} failed: ${scrubOutput(r.stderr.trim()).slice(0, 2000)}`);
      return r.stdout;
    };
    const schemaSql = await readSql(["--schema-only", "--file=-"]);
    const archive: ArchiveFacts = {
      ledger: manifest.ledger, rows: countCopyRows(await readSql(["--data-only", "--file=-"])), policies: countPolicies(schemaSql),
    };
    const referenced = referencedRoles(schemaSql);
    const stamp = options.clock.now().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const database = `zs_restore_proof_${stamp}_${randomUUID().slice(0, 8)}`;
    const dbUrl = new URL(target.connectionString); dbUrl.pathname = `/${database}`;
    const runtimeUrl = new URL(dbUrl); runtimeUrl.username = "zs_runtime"; runtimeUrl.password = "";
    const created: string[] = [];
    let createdDb = false;

    return await withPool(target.connectionString, 1, async (admin) => {
      const dropDatabase = async (): Promise<string | null> => {
        try {
          for (let i = 0; i < 100; i += 1) {
            const left = (await qOne<{ n: number }>(
              admin, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [database]))!.n;
            if (left === 0) break;
            await new Promise((r) => setTimeout(r, 20));
          }
          await admin.query(`DROP DATABASE IF EXISTS ${ident(database)} WITH (FORCE)`);
          return null;
        } catch (error) { return describe(error); }
      };
      try {
        const meta = await qOne<{ su: boolean; major: number }>(admin,
          "SELECT rolsuper AS su, floor(current_setting('server_version_num')::int / 10000)::int AS major "
          + "FROM pg_roles WHERE rolname = current_user");
        if (!meta?.su) refuseRun("the admin URL must log in as a superuser of the throwaway cluster");
        if (!options.allowSharedCluster) {
          const others = await qRows<{ datname: string }>(admin,
            `SELECT datname FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1')
              AND datname NOT LIKE 'zs\\_restore\\_proof\\_%' ESCAPE '\\' ORDER BY 1 LIMIT 10`);
          if (others.length > 0)
            refuseRun(`the cluster is not a throwaway; it also holds ${others.map((r) => r.datname).join(", ")}. Use a new cluster of its own`);
        }
        const dumpMajor = archiveDumpMajor(schemaSql);
        if (dumpMajor === null) refuseRestore("the archive does not name the pg_dump version that wrote it");
        if (dumpMajor > meta.major)
          refuseRestore(`the archive was written by pg_dump ${dumpMajor}; restore it into PostgreSQL ${dumpMajor} or newer, not ${meta.major}`);
        const version = await run(tool, ["--version"], toolEnv);
        const restoreMajor = version.code === 0 ? majorOf(version.stdout, /\(PostgreSQL\) (\d+)/) : null;
        if (restoreMajor === null) refuseRestore("could not read the version of pg_restore");
        if (restoreMajor > meta.major)
          refuseRestore(`pg_restore ${restoreMajor} is newer than the PostgreSQL ${meta.major} server `
            + `and writes settings it rejects; set PG_RESTORE to pg_restore ${meta.major} or older`);

        const client = await admin.connect();
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zs-business:test-logins',0))");
          const ensureRole = async (role: string, clause = "") => {
            if ((await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount) return;
            await client.query(`CREATE ROLE ${ident(role)}${clause}`); created.push(role);
          };
          for (const role of [...referenced, "authenticated"]) if (role !== "zs_runtime") await ensureRole(role, " NOLOGIN");
          await ensureRole("zs_runtime");
          await client.query("ALTER ROLE zs_runtime LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS");
          await client.query("GRANT authenticated TO zs_runtime");
          await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
        finally { client.release(); }

        await admin.query(`CREATE DATABASE ${ident(database)} TEMPLATE template0`);
        createdDb = true;
        await withPool(dbUrl.href, 1, (fresh) => fresh.query("DROP SCHEMA public"));
        const restore = await run(tool,
          ["--exit-on-error", "--single-transaction", "--no-password", `--dbname=${database}`, archivePath],
          {
            ...toolEnv, PGHOST: target.host, PGPORT: target.port, PGUSER: target.user,
            PGPASSWORD: dbUrl.password ? decodeURIComponent(dbUrl.password) : "", PGSSLMODE: "disable",
          });
        const restoreFacts = { tool, exitCode: restore.code, stderr: scrubOutput(restore.stderr.trim()).slice(0, 4000) };
        let checks: CheckResult[] = [{ name: "pg_restore exits 0 in one transaction", ok: restore.code === 0, detail: restoreFacts.stderr || null }];
        if (restore.code === 0)
          checks = checks.concat(await withPool(dbUrl.href, 2, (dbPool) =>
            withPool(runtimeUrl.href, 2, (rtPool) => checkRestoredDatabase(dbPool, rtPool, archive, () => options.clock.now().getTime()))));
        if (poolErrors.length > 0) checks.push({ name: "no unexpected connection errors", ok: false, detail: poolErrors.slice(0, 5) });
        const cleanupError = options.keep ? null : await dropDatabase();
        const dropped = !options.keep && cleanupError === null;
        return {
          ok: checks.every((i) => i.ok) && (options.keep === true || dropped),
          archive: basename(options.archivePath), bytes: bytes.length, sha256: manifest.sha256,
          manifest: { projectRef: manifest.projectRef, createdAt: manifest.createdAt, ledger: manifest.ledger.length },
          database, roles: { referenced, created }, restore: restoreFacts, checks, dropped, cleanupError,
        };
      } catch (error) {
        if (createdDb && !options.keep) {
          const f = await dropDatabase();
          if (f !== null)
            throw new Error(`${describe(error)}; and the throwaway database ${database} could not be dropped (${f}): drop it by hand`);
        }
        throw error;
      }
    });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
