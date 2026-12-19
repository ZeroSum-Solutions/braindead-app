import { assertLocalDatabaseUrl, describeDatabase, type LocalDatabaseTarget } from "../config.js";
import type { SeedSummary } from "./demo.js";

export function runtimeTargetFor(admin: LocalDatabaseTarget, runtimeUrl: string | undefined): LocalDatabaseTarget {
  if (runtimeUrl) return assertLocalDatabaseUrl(runtimeUrl);
  const url = new URL(admin.connectionString);
  url.username = "zs_runtime";
  url.password = "";
  return assertLocalDatabaseUrl(url.href);
}

export const formatSeedReport = (summary: SeedSummary, runtime: LocalDatabaseTarget): string =>
  JSON.stringify({ ...summary, runtimeDatabase: describeDatabase(runtime) }, null, 2);
