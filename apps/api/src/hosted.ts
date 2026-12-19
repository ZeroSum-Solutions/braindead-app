import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { parse } from "pg-connection-string";

const POOLER_HOST = /^aws-\d+-[a-z0-9-]+\.pooler\.supabase\.com$/, PLAIN_FIELDS = new Set(["user", "password", "host", "port", "database"]);
export const PROJECT_REF = /^[a-z]{20}$/;
export interface HostedDatabaseTarget {
  readonly connectionString: string; readonly projectRef: string; readonly role: string; readonly host: string; readonly port: string;
}
export const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const pgCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
export const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const refuser = (action: string) => (reason: string): never => { throw new Error(`Refusing to ${action}: ${reason}`); };
const refuse: (reason: string) => never = refuser("run");
export const describeError = (error: unknown): string => redactSecrets(errMsg(error));

/** Validate an owner-run Supabase pooler URL bound to ZS_TARGET_REF and role; query params are forbidden. */
export function assertHostedDatabaseUrl(value: string, expected: { projectRef: string; role: string }): HostedDatabaseTarget {
  if (!PROJECT_REF.test(expected.projectRef)) refuse("ZS_TARGET_REF must be a Supabase project ref");
  if (!/^postgres(ql)?:\/\//i.test(value)) refuse("database URL must be a postgres:// URL");
  if (value.includes("?")) refuse("database URL must not carry query parameters");
  let config: ReturnType<typeof parse>;
  try { config = parse(value); } catch { refuse("database URL is not a valid URL"); }
  const extra = Object.keys(config).filter((key) => config[key] !== undefined && !PLAIN_FIELDS.has(key));
  if (extra.length > 0) refuse(`database URL must not set ${extra.join(", ")}`);
  const host = (config.host ?? "").toLowerCase();
  if (!POOLER_HOST.test(host)) refuse("database URL must point at a Supabase pooler host");
  if (config.user !== `${expected.role}.${expected.projectRef}`)
    refuse(`database URL must log in as ${expected.role} on project ${expected.projectRef}`);
  if ((config.database ?? "") !== "postgres") refuse("database URL must name the postgres database");
  return { connectionString: value, projectRef: expected.projectRef, role: expected.role, host, port: config.port || "5432" };
}

export const supabaseCa = (): string =>
  readFileSync(new URL("../../../supabase/hosted/supabase-root-2021-ca.crt", import.meta.url), "utf8");
export const hostedPool = (target: HostedDatabaseTarget, max = 2): Pool =>
  new Pool({ connectionString: target.connectionString, max, ssl: { ca: supabaseCa(), rejectUnauthorized: true } });
export const describeHosted = ({ projectRef, role, host, port }: HostedDatabaseTarget) => ({ projectRef, role, host, port });

/** Redact connection strings, passwords, JWTs, and Supabase sb_ API keys from logs and receipts. */
export const redactSecrets = (text: string): string => text
  .replace(/\b(postgres(?:ql)?|socket):\/\/[^\s"'`]*/gi, "$1://[redacted]")
  .replace(/\b(password|PGPASSWORD)\s*=\s*('[^']*'|"[^"]*"|\S+)/gi, "$1=[redacted]")
  .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted-jwt]")
  .replace(/\bsb_(secret|publishable)_[A-Za-z0-9_-]+/g, "sb_$1_[redacted]");
