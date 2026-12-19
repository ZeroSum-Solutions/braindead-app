import { describe, expect, it } from "vitest";
import { assertThrowawayDatabaseEnv, childEnv, isDatabaseVariable } from "../e2e/live/child-env";

const DB = "zs_e2e_mf2abc_1a2b3c";
const local = (user: string, db = DB) => `postgres://${user}@127.0.0.1:55432/${db}`;
const shell = {
  PATH: "/usr/bin", HOME: "/Users/dev", LC_ALL: "en_US.UTF-8",
  DATABASE_URL: "postgres://postgres@127.0.0.1:55432/zs_dev",
  RUNTIME_DATABASE_URL: "postgres://zs_runtime@db.abcd.supabase.co:5432/postgres",
  ZS_TEST_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/postgres",
  PGHOST: "db.abcd.supabase.co", PGPASSWORD: "hunter2",
  SUPABASE_DB_URL: "postgres://postgres@db.abcd.supabase.co:5432/postgres",
  JWT_SECRET: "a-long-local-secret-from-the-shell-000000",
  ZS_API_TOKEN: "eyJ.shell.token", NEXT_PUBLIC_API_TOKEN: "eyJ.old.token",
  NODE_OPTIONS: "--require ./evil.js",
};

describe("e2e:live child env", () => {
  it("passes only minimal env plus harness overrides and accepts loopback throwaway DBs", () => {
    expect(childEnv({ DATABASE_URL: local("postgres") }, shell))
      .toEqual({ PATH: "/usr/bin", HOME: "/Users/dev", LC_ALL: "en_US.UTF-8", FORCE_COLOR: "0", DATABASE_URL: local("postgres") });
    const both = childEnv({ DATABASE_URL: local("postgres"), RUNTIME_DATABASE_URL: local("zs_runtime") }, shell);
    expect(() => assertThrowawayDatabaseEnv(both, DB)).not.toThrow();
    expect(() => assertThrowawayDatabaseEnv(childEnv({}, shell), DB)).not.toThrow();
    expect(() => assertThrowawayDatabaseEnv({ SUPABASE_URL: "http://127.0.0.1:43210", SUPABASE_ANON_KEY: "anything" }, DB)).not.toThrow();
  });

  it("rejects inherited DB env vars, non-throwaway/remote DB URLs, and non-loopback SUPABASE_URL", () => {
    const vars = ["DATABASE_URL", "RUNTIME_DATABASE_URL", "ZS_TEST_DATABASE_URL", "SUPABASE_DB_URL", "PGHOST", "PGPASSWORD"] as const;
    for (const name of vars) expect(() => assertThrowawayDatabaseEnv({ [name]: shell[name] }, DB), name).toThrow();
    for (const [val, db, msg] of [
      [`postgres://postgres@10.0.0.5:55432/${DB}`, DB, /loopback/], [local("postgres", "postgres"), DB, /must name/],
      [`${local("postgres")}?host=db.example.com`, DB, /query/], [`mysql://root@127.0.0.1/${DB}`, DB, /postgres/],
      [local("postgres", "zs_dev"), "zs_dev", /zs_e2e_/],
    ] as const) expect(() => assertThrowawayDatabaseEnv({ DATABASE_URL: val }, db), val).toThrow(msg);
    for (const n of ["DATABASE_URL", "RUNTIME_DATABASE_URL", "DIRECT_DB_URL", "POSTGRES_URL", "SUPABASE_URL", "PGDATABASE"]) {
      expect(isDatabaseVariable(n), n).toBe(true);
    }
    for (const n of ["PATH", "JWT_SECRET", "PORT", "DEBUG"]) expect(isDatabaseVariable(n), n).toBe(false);
    const badAuth = ["https://abcd.supabase.co", "http://db.example.com:5432",
      "http://127.0.0.1:43210/rest", local("postgres"), "nonsense"];
    for (const val of badAuth) expect(() => assertThrowawayDatabaseEnv({ SUPABASE_URL: val, SUPABASE_ANON_KEY: "x" }, DB)).toThrow(/fake/);
  });
});
