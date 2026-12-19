import type { Pool } from "pg";
import { parse } from "pg-connection-string";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const PLAIN_FIELDS = new Set(["user", "password", "host", "port", "database"]);

export interface LocalDatabaseTarget {
  readonly connectionString: string; readonly host: string; readonly port: string; readonly database: string; readonly user: string;
}

function refuse(reason: string): never { throw new Error(`Refusing to run: ${reason}`); }

/** Refuses query strings, unix sockets, multi-host lists, and non-loopback targets. */
export function assertLocalDatabaseUrl(value: string): LocalDatabaseTarget {
  if (!/^postgres(ql)?:\/\//i.test(value)) refuse("database URL must be a postgres:// URL");
  if (value.includes("?")) refuse("database URL must not carry query parameters");
  let config: ReturnType<typeof parse>;
  try { config = parse(value); } catch { refuse("database URL is not a valid URL"); }
  const extra = Object.keys(config).filter((key) => config[key] !== undefined && !PLAIN_FIELDS.has(key));
  if (extra.length > 0) refuse(`database URL must not set ${extra.join(", ")}`);
  const host = (config.host ?? "").toLowerCase();
  if (!LOOPBACK.has(host)) refuse("database URL must point at 127.0.0.1 or localhost");
  return { connectionString: value, host, port: config.port || "5432", database: config.database ?? "", user: config.user ?? "" };
}

export function assertLocalPool(pool: Pool): LocalDatabaseTarget {
  const { connectionString, host, port, user, database } = pool.options;
  if (typeof connectionString !== "string") refuse("database pool must be built from a checked connection string");
  if ([host, port, user, database].some((v) => v !== undefined)) {
    refuse("database pool must not override the connection string's host, port, user or database");
  }
  return assertLocalDatabaseUrl(connectionString);
}

export const describeDatabase = ({ host, port, database }: LocalDatabaseTarget) => ({ host, port, database });
