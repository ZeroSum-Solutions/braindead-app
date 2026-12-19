import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, testAdminUrl, type TestDatabase } from "@zs/db/testing";
import { BACKUP_EXTENSIONS, MANIFEST_FORMAT, readLedger, takeBackup } from "../src/hosted-backup.js";
import {
  archiveDumpMajor, checkRestoredDatabase, countCopyRows, countPolicies, referencedRoles, restoreProof, scrubOutput, type RunTool,
} from "../src/restore-proof.js";
import { resolvePgTool } from "../src/pg-tools.js";
import { shaHex } from "./setup/t11-helpers.js";

const REF = "prodprodprodprodprod";
const majorOf = (tool: "pg_dump" | "pg_restore") => {
  try { return Number(/(\d+)\./.exec(execFileSync(resolvePgTool(tool), ["--version"], { encoding: "utf8" }))?.[1] ?? NaN); }
  catch { return null; }
};
const [dumpMajor, restoreMajor] = [majorOf("pg_dump"), majorOf("pg_restore")];
const serverMajor = async (db: TestDatabase) =>
  Math.floor(Number((await db.pool.query<{ v: string }>("SELECT current_setting('server_version_num') AS v")).rows[0]!.v) / 10000);
async function fakeArchive(dir: string, name: string, projectRef = REF) {
  const [bytes, path] = [Buffer.concat([Buffer.from("PGDMP"), Buffer.from(name)]), join(dir, name)];
  await writeFile(path, bytes);
  await writeFile(`${path}.manifest.json`, JSON.stringify({ format: MANIFEST_FORMAT, projectRef, archive: name,
    bytes: bytes.length, sha256: shaHex(bytes), createdAt: new Date().toISOString(), ledger: [{ name: "001_x.sql", checksum: "abc" }] }));
  return path;
}
const stubRestore = (version: string, dump: number | null): RunTool => async (_f, args) => {
  if (args.includes("--version")) return { code: 0, stdout: version, stderr: "" };
  if (args.includes("--schema-only"))
    return { code: 0, stdout: dump === null ? "SET x = 1;\n" : `-- Dumped by pg_dump version ${dump}.0\n`, stderr: "" };
  if (args.includes("--data-only")) return { code: 0, stdout: "", stderr: "" };
  throw new Error("the guards must refuse before pg_restore restores anything");
};

describe("archive parsing & backup extensions", () => {
  it("parses COPY counts, referenced roles/policies, dump major, scrubs output, and lists migration extensions", async () => {
    const copySql = ["SET statement_timeout = 0;", "COPY public.crm_contacts (tenant_id, id) FROM stdin;", "a\t1", "a\t2", "\\.",
      "COPY zs_internal.schema_migrations (name, checksum) FROM stdin;", "\\.", 'COPY public."Odd" (x) FROM stdin;', "v", "\\."].join("\n");
    expect(Object.fromEntries(countCopyRows(copySql)))
      .toEqual({ "public.crm_contacts": 2, "zs_internal.schema_migrations": 0, "public.Odd": 1 });
    expect(() => countCopyRows("COPY public.t (x) FROM stdin;\nrow")).toThrow(/ends inside/);
    const roleSql = ["ALTER TABLE public.t OWNER TO zs_migrator;", "ALTER FUNCTION extensions.f() OWNER TO supabase_admin;",
      "GRANT SELECT ON TABLE public.t TO authenticated;", "GRANT ALL ON SCHEMA public TO zs_migrator WITH GRANT OPTION;",
      "REVOKE ALL ON TABLE public.t FROM PUBLIC;", "REVOKE ALL ON FUNCTION public.f() FROM anon;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA extensions GRANT ALL ON TABLES TO postgres;",
      'CREATE POLICY p ON public.t FOR SELECT TO authenticated, "Odd Role" USING ((tenant_id = x));',
      "CREATE POLICY q ON public.t TO zs_dispatcher", "    grant usage on schema graphql to secret_body_role;"].join("\n");
    expect([referencedRoles(roleSql), countPolicies(roleSql)])
      .toEqual([["Odd Role", "anon", "authenticated", "supabase_admin", "zs_dispatcher", "zs_migrator"].sort(), 2]);
    expect([archiveDumpMajor("--\n-- Dumped from database version 17.11\n-- Dumped by pg_dump version 17.11 (Homebrew)\n"),
      archiveDumpMajor("SET x = 1;")]).toEqual([17, null]);
    const out = scrubOutput(['pg_restore: error: could not execute query: ERROR:  null value in column "x" violates not-null constraint',
      "DETAIL:  Failing row contains (a1, jane@example.com).", 'CONTEXT:  COPY crm_contacts, line 3: "jane@example.com"',
      "Command was: INSERT INTO public.t VALUES ('jane@example.com');",
      "connect postgres://u:secret@db.example.com/postgres failed"].join("\n"));
    expect([out.includes("violates not-null constraint"), /jane|secret|DETAIL|CONTEXT|Command was/.test(out)]).toEqual([true, false]);
    const dir = new URL("../../../supabase/migrations/", import.meta.url);
    const names = new Set<string>();
    for (const f of await readdir(dir))
      for (const m of (await readFile(new URL(f, dir), "utf8")).matchAll(/CREATE EXTENSION(?: IF NOT EXISTS)? "?([a-z0-9_-]+)"?/gi))
        names.add(m[1]!);
    expect([names.size > 0, [...names].filter((n) => !(BACKUP_EXTENSIONS as readonly string[]).includes(n))]).toEqual([true, []]);
  });
});

describe("restore proof refusals & local cluster checks", () => {
  let db: TestDatabase, dir: string;
  const [tenantA, tenantB] = [randomUUID(), randomUUID()];
  const q = (sql: string, p: unknown[] = []) => db.pool.query(sql, p);
  beforeAll(async () => {
    [db, dir] = [await createTestDatabase(), await mkdtemp(join(tmpdir(), "zs-restore-proof-test-"))];
    await q("INSERT INTO tenants (tenant_id, name) VALUES ($1, 'A'), ($2, 'B')", [tenantA, tenantB]);
    for (const [t, n] of [[tenantA, 3], [tenantB, 2]] as const)
      for (let i = 0; i < n; i += 1)
        await q("INSERT INTO crm_contacts (tenant_id, id, display_name, created_at, updated_at) VALUES ($1, $2, $3, now(), now())",
          [t, randomUUID(), `c${i}`]);
  });
  afterAll(async () => { await db?.close(); await rm(dir, { recursive: true, force: true }); });
  const proofOpts = { expectedProjectRef: REF, adminUrl: testAdminUrl().href, clock: { now: () => new Date() },
    searchPath: process.env.PATH, allowSharedCluster: true };
  const roundTrip = async () =>
    dumpMajor !== null && restoreMajor !== null && dumpMajor === await serverMajor(db) && restoreMajor <= dumpMajor;
  const backUp = async (out: string) => {
    const u = new URL(db.url);
    await takeBackup({
      pool: db.pool, rootCertFile: null, projectRef: REF, out, clock: { now: () => new Date() }, searchPath: process.env.PATH,
      connection: { host: u.hostname, port: u.port, user: decodeURIComponent(u.username), password: "", database: u.pathname.slice(1) },
    });
  };
  const archiveFacts = async () => {
    const rows = new Map<string, number>();
    const tables = await q(`SELECT n.nspname || '.' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'zs_internal') AND c.relkind = 'r'`);
    for (const { table } of tables.rows as { table: string }[])
      rows.set(table, (await q(`SELECT count(*)::int AS n FROM ONLY ${table}`)).rows[0]!.n);
    const policies = (await q(`SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace IN ('public'::regnamespace, 'zs_internal'::regnamespace)`)).rows[0]!.n;
    return { ledger: await readLedger(db.pool), rows, policies };
  };

  it("refuses shared cluster, bad versions/refs, tampered manifest, and non-loopback cluster", async () => {
    const s = await serverMajor(db);
    const [shared, client, dumped, other] = await Promise.all([fakeArchive(dir, "shared.dump"), fakeArchive(dir, "client.dump"),
      fakeArchive(dir, "dumped.dump"), fakeArchive(dir, "other.dump", "otherotherotherother")]);
    const copy = join(dir, "tampered.dump");
    await writeFile(copy, "PGDMP-changed!!");
    await writeFile(`${copy}.manifest.json`, (await readFile(`${shared}.manifest.json`, "utf8")).replace("shared.dump", "tampered.dump"));
    for (const [opts, pat] of [
      [{ ...proofOpts, allowSharedCluster: false, archivePath: shared, run: stubRestore("pg_restore (PostgreSQL) 1.0", 1) },
        /cluster is not a throwaway; it also holds .*zs_test_/],
      [{ ...proofOpts, archivePath: client, run: stubRestore(`pg_restore (PostgreSQL) ${s + 1}.0`, s) },
        new RegExp(`pg_restore ${s + 1} is newer than the PostgreSQL ${s} server`)],
      [{ ...proofOpts, archivePath: client, run: stubRestore("garbage", s) }, /version of pg_restore/],
      [{ ...proofOpts, archivePath: dumped, run: stubRestore(`pg_restore (PostgreSQL) ${s}.0`, s + 1) },
        new RegExp(`written by pg_dump ${s + 1}; restore it into PostgreSQL ${s + 1} or newer, not ${s}`)],
      [{ ...proofOpts, archivePath: dumped, run: stubRestore(`pg_restore (PostgreSQL) ${s}.0`, null) },
        /does not name the pg_dump version/],
      [{ ...proofOpts, archivePath: other, run: stubRestore("pg_restore (PostgreSQL) 1.0", 1) },
        /taken from project otherotherotherother, not prodprodprodprodprod/],
      [{ ...proofOpts, expectedProjectRef: "", archivePath: other, run: stubRestore("pg_restore (PostgreSQL) 1.0", 1) },
        /pass the project ref/],
      [{ ...proofOpts, archivePath: copy }, /sha256/],
      [{ ...proofOpts, archivePath: shared, adminUrl: "postgres://postgres@db.example.com:5432/postgres" }, /127\.0\.0\.1 or localhost/],
    ] as [Parameters<typeof restoreProof>[0], RegExp][]) await expect(restoreProof(opts)).rejects.toThrow(pat);
  });
  it("backs up, restores into a throwaway database, passes every check and drops it", async (ctx) => {
    if (!(await roundTrip())) ctx.skip();
    const out = join(dir, "proof.dump");
    await backUp(out);
    const rep = await restoreProof({ ...proofOpts, archivePath: out });
    const d = rep.checks.at(-1)!.detail as {
      tenantA: { id: string }; tenantB: { id: string }; unproven: { tables: number; names: string[] }; foreignDeleteProbes: number;
    };
    expect([rep.checks.filter((c) => !c.ok), rep.ok, rep.dropped, rep.checks.length, d.tenantA.id, d.tenantB.id,
      d.unproven.tables > 0, d.unproven.names.includes("crm_contacts"), d.foreignDeleteProbes > 0,
      (await q("SELECT 1 FROM pg_database WHERE datname = $1", [rep.database])).rowCount])
      .toEqual([[], true, true, 6, tenantA, tenantB, true, false, true, 0]);
  });
  it("reports a throwaway database it cannot drop, with its name and reason, and fails", async (ctx) => {
    if (!(await roundTrip())) ctx.skip();
    const out = join(dir, "cleanup.dump");
    await backUp(out);
    let name = "";
    const run: RunTool = async (file, args, env) => {
      const done = await promisify(execFile)(file, args, { env, encoding: "utf8", maxBuffer: 512 << 20 })
        .then((r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }))
        .catch((e: { code?: number; stdout?: string; stderr?: string }) =>
          ({ code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));
      const dbArg = args.find((a) => a.startsWith("--dbname="));
      if (dbArg && done.code === 0) { name = dbArg.slice("--dbname=".length); await q(`ALTER DATABASE "${name}" IS_TEMPLATE true`); }
      return done;
    };
    const rep = await restoreProof({ ...proofOpts, archivePath: out, run });
    try {
      expect([rep.dropped, rep.ok, rep.database, rep.checks.filter((c) => !c.ok)]).toEqual([false, false, name, []]);
      expect(rep.cleanupError).toMatch(/template/i);
    } finally { await q(`ALTER DATABASE "${name}" IS_TEMPLATE false`); await q(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); }
  });
  it("fails checks on unforced RLS, missing policy/rows, tenant leaks, and non-privilege errors", async () => {
    const facts = await archiveFacts();
    const checks = () => checkRestoredDatabase(db.pool, db.runtimePool, facts);
    const failing = async () => (await checks()).filter((c) => !c.ok).map((c) => c.name);
    expect(await failing()).toEqual([]);
    await q("ALTER TABLE crm_contacts NO FORCE ROW LEVEL SECURITY");
    expect(await failing()).toEqual([expect.stringMatching(/forces RLS/)]);
    await q("ALTER TABLE crm_contacts FORCE ROW LEVEL SECURITY");
    await q("DELETE FROM crm_contacts WHERE tenant_id = $1 AND display_name = 'c0'", [tenantB]);
    expect(await failing()).toEqual([expect.stringMatching(/exactly the rows/)]);
    await q("CREATE POLICY restore_proof_leak ON crm_contacts FOR SELECT TO authenticated USING (true)");
    try {
      expect(await failing()).toEqual(expect.arrayContaining([
        "two-tenant denial under the runtime role: neither tenant reads or updates the other's rows, no tenant reads nothing",
        "every tenant table enables and forces RLS and has a policy; every archived policy is restored"]));
    } finally { await q("DROP POLICY restore_proof_leak ON crm_contacts"); }
    const denial = async () => (await checks()).find((c) => c.name.startsWith("two-tenant denial"))!;
    expect((await denial()).ok).toBe(true);
    await q("GRANT UPDATE, DELETE ON crm_contacts TO authenticated");
    await q("CREATE POLICY restore_proof_leak ON crm_contacts FOR ALL TO authenticated USING (true) WITH CHECK (true)");
    try {
      const res = await denial();
      const leaks = (res.detail as { leaks: Record<string, [string, string | number][]> }).leaks;
      expect(res.ok).toBe(false);
      for (const k of ["aUpdatesB", "bUpdatesA", "aDeletesB", "bDeletesA", "noTenantUpdates", "noTenantDeletes"])
        expect(leaks[k], k).toEqual([["crm_contacts", expect.any(Number)]]);
      await q("CREATE FUNCTION restore_proof_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$");
      await q("CREATE TRIGGER restore_proof_boom BEFORE UPDATE ON crm_contacts FOR EACH ROW EXECUTE FUNCTION restore_proof_boom()");
      try {
        expect(((await denial()).detail as { leaks: Record<string, [string, string][]> }).leaks.aUpdatesB)
          .toEqual([["crm_contacts", "error P0001"]]);
      }
      finally { await q("DROP TRIGGER restore_proof_boom ON crm_contacts"); await q("DROP FUNCTION restore_proof_boom()"); }
    } finally {
      await q("DROP POLICY restore_proof_leak ON crm_contacts");
      await q("REVOKE UPDATE, DELETE ON crm_contacts FROM authenticated");
      await q("GRANT UPDATE (display_name, normalized_email, e164_phone, updated_at) ON crm_contacts TO authenticated");
    }
  });
});
