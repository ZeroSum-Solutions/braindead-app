import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, open, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";
import { z } from "zod";
import { PROJECT_REF, refuser } from "./hosted.js";
import { resolvePgTool } from "./pg-tools.js";
import { assertPgArchive, sameLedger } from "./script-utils.js";

export interface LedgerEntry { readonly name: string; readonly checksum: string }
export interface BackupFacts {
  bytes: number; sha256: string; createdAt: string; tables: number;
  manifest: { projectRef: string; createdAt: string; ledger: number };
}
export type RunProgram = (file: string, args: string[], options: { env?: Record<string, string>; maxBuffer: number }) => Promise<{ stdout: string }>;

export const MANIFEST_FORMAT = "zs-backup-manifest/1";
export const BACKUP_EXTENSIONS = ["btree_gist"] as const;
export const MAX_BACKUP_AGE_MS = 2 * 3600_000;
const FUTURE_SLACK_MS = 60_000;

const manifestSchema = z.strictObject({
  format: z.literal(MANIFEST_FORMAT), projectRef: z.string().regex(PROJECT_REF), archive: z.string().min(1),
  bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/), createdAt: z.iso.datetime(),
  ledger: z.array(z.strictObject({ name: z.string(), checksum: z.string() })),
});
export type BackupManifest = z.infer<typeof manifestSchema>;

const defaultRun: RunProgram = async (file, args, options) => ({
  stdout: (await promisify(execFile)(file, args, { ...options, encoding: "utf8" })).stdout,
});
const [refuse, refuseBackup, refuseRestore] = [refuser("apply"), refuser("back up"), refuser("restore")];
export const manifestPathFor = (archivePath: string) => `${archivePath}.manifest.json`;
const sha256Hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const exists = (path: string) => access(path).then(() => true, () => false);
const checkAge = (now: Date, ts: number, label: string, fail: (r: string) => never) => {
  const age = now.getTime() - ts;
  if (Number.isNaN(age) || age < -FUTURE_SLACK_MS || age > MAX_BACKUP_AGE_MS)
    fail(`the backup must be made within the last two hours (${label})`);
};

export async function readLedger(pool: Pick<Pool, "query">): Promise<LedgerEntry[]> {
  const ok = (await pool.query<{ ok: boolean }>("SELECT to_regclass('zs_internal.schema_migrations') IS NOT NULL AS ok")).rows[0]?.ok;
  return ok ? (await pool.query<LedgerEntry>("SELECT name, checksum FROM zs_internal.schema_migrations ORDER BY name")).rows : [];
}
export async function currentTables(pool: Pick<Pool, "query">): Promise<string[]> {
  return (await pool.query<{ table: string }>(
    `SELECT n.nspname || ' ' || c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'zs_internal') AND c.relkind = 'r' ORDER BY 1`)).rows.map((r) => r.table);
}

export interface TakeBackupOptions {
  readonly pool: Pick<Pool, "query">;
  readonly connection: { host: string; port: string; user: string; password: string; database: string };
  readonly rootCertFile: string | null; readonly projectRef: string; readonly out: string;
  readonly clock: { now(): Date }; readonly pgDump?: string | undefined;
  readonly searchPath?: string | undefined; readonly run?: RunProgram;
}

export async function takeBackup(options: TakeBackupOptions): Promise<BackupManifest> {
  const manifestPath = manifestPathFor(options.out);
  if ((await exists(options.out)) || (await exists(manifestPath)))
    refuseBackup("the archive or its manifest already exists; pick a new name");
  const createdAt = options.clock.now();
  const before = await readLedger(options.pool);
  const { host, port, user, password, database } = options.connection;
  const env: Record<string, string> = {
    ...(options.searchPath === undefined ? {} : { PATH: options.searchPath }),
    PGHOST: host, PGPORT: port, PGUSER: user, PGPASSWORD: password, PGDATABASE: database,
    ...(options.rootCertFile === null ? { PGSSLMODE: "disable" } : { PGSSLMODE: "verify-full", PGSSLROOTCERT: options.rootCertFile }),
  };
  await (options.run ?? defaultRun)(options.pgDump ?? resolvePgTool("pg_dump"), [
    "--format=custom", "--no-password", "--schema=public", "--schema=zs_internal", "--schema=extensions",
    ...BACKUP_EXTENSIONS.map((name) => `--extension=${name}`), `--file=${options.out}`,
  ], { env, maxBuffer: 1 << 20 });
  if (!sameLedger(before, await readLedger(options.pool))) refuseBackup("the migration ledger changed during the dump; take a new backup");
  const bytes = await readFile(options.out);
  const manifest: BackupManifest = {
    format: MANIFEST_FORMAT, projectRef: options.projectRef, archive: basename(options.out),
    bytes: bytes.length, sha256: sha256Hex(bytes), createdAt: createdAt.toISOString(),
    ledger: before.map(({ name, checksum }) => ({ name, checksum })),
  };
  const file = await open(manifestPath, "wx");
  try { await file.writeFile(JSON.stringify(manifest, null, 2) + "\n"); } finally { await file.close(); }
  return manifest;
}

async function loadCheckedManifest(archivePath: string, archive: Buffer, fail: (r: string) => never): Promise<BackupManifest> {
  const manifestPath = manifestPathFor(archivePath);
  const text = await readFile(manifestPath, "utf8").catch(() =>
    fail(`the backup has no manifest (${basename(manifestPath)}); take it with db:hosted-backup`));
  let parsed: ReturnType<typeof manifestSchema.safeParse>;
  try { parsed = manifestSchema.safeParse(JSON.parse(text)); } catch { fail("the backup manifest is not JSON"); }
  if (!parsed.success) fail("the backup manifest is malformed");
  const manifest = parsed.data;
  if (manifest.archive !== basename(archivePath)) fail("the backup manifest describes another archive file");
  if (manifest.bytes !== archive.length || manifest.sha256 !== sha256Hex(archive)) fail("the archive's sha256 does not match its manifest");
  return manifest;
}

export const readBackupManifest = (archivePath: string, archive: Buffer) => loadCheckedManifest(archivePath, archive, refuseRestore);

export async function verifyBackupManifest(
  archivePath: string, archive: Buffer, expected: { projectRef: string; ledger: readonly LedgerEntry[]; now: Date },
): Promise<BackupManifest> {
  const manifest = await loadCheckedManifest(archivePath, archive, refuse);
  if (manifest.projectRef !== expected.projectRef)
    refuse(`the backup was taken from project ${manifest.projectRef}, not ZS_TARGET_REF ${expected.projectRef}`);
  checkAge(expected.now, Date.parse(manifest.createdAt), `manifest created at ${manifest.createdAt}`, refuse);
  if (!sameLedger(manifest.ledger, expected.ledger)) refuse("the backup manifest's migration ledger does not match this database");
  return manifest;
}

export interface CheckBackupOptions {
  readonly projectRef: string; readonly ledger: readonly LedgerEntry[]; readonly tables: readonly string[];
  readonly now: Date; readonly pgRestore?: string | undefined; readonly run?: RunProgram;
}

export async function checkBackup(path: string, options: CheckBackupOptions): Promise<BackupFacts> {
  const bytes = await readFile(path);
  assertPgArchive(bytes, refuse, "the backup is not a pg_dump -Fc archive");
  const manifest = await verifyBackupManifest(path, bytes, { projectRef: options.projectRef, ledger: options.ledger, now: options.now });
  const run = options.run ?? defaultRun;
  const restore = (args: string[], maxBuffer = 1 << 20) => run(options.pgRestore ?? resolvePgTool("pg_restore"), [...args, path], { maxBuffer });
  await restore(["--file=/dev/null"]);
  const { stdout: toc } = await restore(["--list"], 16 << 20);
  const created = /^;\s+Archive created at (.+)$/m.exec(toc)?.[1]?.trim() ?? "";
  const createdAt = new Date(created.replace(/ [A-Za-z]+$/, ""));
  checkAge(options.now, createdAt.getTime(), `archive created at ${created || "unknown"}`, refuse);
  const missing = options.tables.filter((t) => !toc.includes(` TABLE ${t} `) || !toc.includes(` TABLE DATA ${t} `));
  if (missing.length > 0) refuse(`the backup lacks the definition or data of ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`);
  if (options.ledger.length > 0) {
    const { stdout: data } = await restore(["--data-only", "--schema=zs_internal", "--table=schema_migrations", "--file=-"]);
    const ledger = data.split("\n").filter((l) => /^\d{14}_[a-z0-9_]+\.sql\t/.test(l)).map((l) => l.split("\t")[0]).sort();
    if (JSON.stringify(ledger) !== JSON.stringify(options.ledger.map((r) => r.name).sort()))
      refuse("the backup's migration ledger does not match this database");
  }
  return {
    bytes: bytes.length, sha256: manifest.sha256, createdAt: createdAt.toISOString(), tables: options.tables.length,
    manifest: { projectRef: manifest.projectRef, createdAt: manifest.createdAt, ledger: manifest.ledger.length },
  };
}
