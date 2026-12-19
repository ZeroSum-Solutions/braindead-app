import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";

export interface MigrateOptions { readonly dryRun?: boolean; readonly expect?: readonly MigrationRecord[] }
export interface MigrationRecord { readonly name: string; readonly checksum: string }

export async function migrate(
  pool: Pool, directory = new URL("../../../supabase/migrations/", import.meta.url), options: MigrateOptions = {},
): Promise<MigrationRecord[]> {
  const applied: MigrationRecord[] = [], client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'; "
      + "SELECT pg_advisory_xact_lock(hashtextextended('zs-business:migrations',0)); "
      + "CREATE SCHEMA IF NOT EXISTS zs_internal; REVOKE ALL ON SCHEMA zs_internal FROM PUBLIC; "
      + "CREATE TABLE IF NOT EXISTS zs_internal.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL)");
    for (const name of (await readdir(directory)).filter((n) => /^\d{14}_[a-z0-9_]+\.sql$/.test(n)).sort()) {
      const source = await readFile(new URL(name, directory), "utf8");
      const checksum = createHash("sha256").update(source).digest("hex");
      const prev = (await client.query<{ checksum: string }>("SELECT checksum FROM zs_internal.schema_migrations WHERE name=$1", [name])).rows[0];
      if (prev) { if (prev.checksum !== checksum) throw new Error(`Applied migration changed: ${name}`); continue; }
      await client.query(source);
      await client.query("INSERT INTO zs_internal.schema_migrations (name,checksum) VALUES ($1,$2)", [name, checksum]);
      applied.push({ name, checksum });
    }
    const exp = options.expect;
    if (exp && (applied.length !== exp.length || applied.some((r, i) => r.name !== exp[i]!.name || r.checksum !== exp[i]!.checksum)))
      throw new Error("Pending migrations differ from the expected set; rolled back");
    await client.query(options.dryRun ? "ROLLBACK" : "COMMIT");
    return applied;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally { client.release(discard); }
}
