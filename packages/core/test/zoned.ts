import { createRuntimePool, createScopedDatabase, type ScopedDatabase } from "@zs/db";
import type { TestDatabase } from "@zs/db/testing";

/** Runtime-role pool set to America/Los_Angeles (pre-1883 LMT offset has seconds, catching rounding). */
export function zonedRuntimePool(database: TestDatabase) {
  const url = new URL(database.url);
  url.username = "zs_runtime";
  url.password = "";
  url.searchParams.set("options", "-c TimeZone=America/Los_Angeles");
  return createRuntimePool({
    connectionString: url.href, max: 1,
    onError: (summary) => { throw new Error(`zoned test pool: ${summary.code ?? ""} ${summary.message}`); },
  });
}

export async function inLosAngeles<T>(database: TestDatabase, work: (db: ScopedDatabase) => Promise<T>): Promise<T> {
  const prev = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  const zoned = zonedRuntimePool(database);
  try { return await work(createScopedDatabase(zoned)); }
  finally {
    await zoned.end();
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
}
