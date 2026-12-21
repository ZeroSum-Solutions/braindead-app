// Strict allowlisted child env for e2e:live: every DB URL must name this run's loopback zs_e2e_* DB.
export type Env = Record<string, string | undefined>;
const INHERIT = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "TERM", "TZ", "CI"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const THROWAWAY_DATABASE = /^zs_e2e_[a-z0-9_]+$/;
export const isDatabaseVariable = (name: string) =>
  /^PG[A-Z]/.test(name) || /DATABASE|(^|_)DB(_|$)|POSTGRES|SUPABASE/i.test(name);

export function childEnv(set: Record<string, string>, parent: Env = process.env): Env {
  const env: Env = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && (INHERIT.has(k) || k.startsWith("LC_"))) env[k] = v;
  return { ...env, FORCE_COLOR: "0", ...set };
}

export function assertThrowawayDatabaseEnv(env: Env, database: string): void {
  if (!THROWAWAY_DATABASE.test(database)) throw new Error(`e2e:live database must be a zs_e2e_* name, not ${database}`);
  for (const [name, value] of Object.entries(env)) {
    if (!isDatabaseVariable(name) || name === "SUPABASE_ANON_KEY") continue;
    if (name === "SUPABASE_URL") {
      const url = URL.parse(value ?? "");
      if (url?.protocol !== "http:" || !LOOPBACK.has(url.hostname.toLowerCase()) || url.pathname !== "/" || url.search) {
        throw new Error("SUPABASE_URL must be the run's fake auth server on loopback");
      }
      continue;
    }
    if (/^PG[A-Z]/.test(name)) throw new Error(`e2e:live children must not get ${name}`);
    let url: URL;
    try { url = new URL(value ?? ""); } catch { throw new Error(`${name} is not a database URL`); }
    if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error(`${name} is not a postgres:// URL`);
    if (!LOOPBACK.has(url.hostname.toLowerCase())) throw new Error(`${name} must point at loopback, not ${url.hostname}`);
    if (url.search || url.hash) throw new Error(`${name} must not carry query parameters`);
    const db = decodeURIComponent(url.pathname.slice(1));
    if (db !== database) throw new Error(`${name} must name ${database}, not ${url.pathname.slice(1) || "(none)"}`);
  }
}
