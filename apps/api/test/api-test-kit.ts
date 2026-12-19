// Shared helpers for API tests in the actions..connections-worker lane.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { apiErrorBodySchema } from "@zs/contracts";
import type { App } from "../src/app.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { signDevToken } from "../src/dev-token.js";
import { call, SECRET, type ApiHarness, type Call, type MemberSetup } from "./helpers.js";

export const LOCAL_URL = "postgres://zs_runtime@127.0.0.1:55432/zs_dev";
export const LOCAL_SVC = "postgres://postgres@127.0.0.1:55432/postgres";
export const DB_PW = ["pw", "e".repeat(20)].join("-");
export const REMOTE_SVC = `postgres://postgres:${DB_PW}@db.abcd.supabase.co:5432/postgres`;
export const CA_CERT = ["-----BEGIN CERTIFICATE-----", "MIIBtest", "-----END CERTIFICATE-----"].join("\n");
export const CRON_SECRET = ["test", "cron", "c".repeat(32)].join("-");
export const BASE_ENV: Record<string, string> = {
  DATABASE_URL: LOCAL_URL, SESSION_CHECK: "local-stub", JWT_VERIFIER: "hs256", JWT_SECRET: SECRET,};
type EnvMap = Record<string, string | undefined>;
type Parser = (env: EnvMap) => unknown;
export const omit = <T extends Record<string, unknown>>(obj: T, key: string): EnvMap =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key)) as EnvMap;
export const noSecrets = (msg: string, secrets: readonly string[]) => { for (const s of secrets) expect(msg).not.toContain(s); };
export function parseErr(fn: Parser, env: EnvMap) {
  try { fn(env); } catch (err) { return (err as Error).message; }
  throw new Error("env parser accepted invalid input");
}
export function checkBadEnv(fn: Parser, base: EnvMap, cases: ReadonlyArray<readonly [EnvMap, RegExp | string]>, s: readonly string[] = []) {
  for (const [over, pat] of cases) {
    const msg = parseErr(fn, { ...base, ...over });
    if (pat instanceof RegExp) expect(msg, JSON.stringify(over)).toMatch(pat); else expect(msg, JSON.stringify(over)).toContain(pat);
    if (s.length) noSecrets(msg, s);
  }}
export function checkMissing(fn: Parser, base: EnvMap, keys: readonly string[], s: readonly string[] = [],
  pat = (k: string) => new RegExp(`^Invalid environment: .*${k}`)) {
  for (const k of keys) {
    const msg = parseErr(fn, omit(base, k));
    expect(msg, k).toMatch(pat(k));
    if (s.length) noSecrets(msg, s);
  }}

export function checkWorkerCron<T extends { budgetMs: number }>(parse: (env: EnvMap) => { runner: T | null; cronSecret: string | null },
  fits: (r: T | null) => void, on: EnvMap, dbKey: string, budgetKey: string, high = "60000",) {
  const long = parse({ ...on, [budgetKey]: high }).runner;
  expect(long).toMatchObject({ budgetMs: Number(high) });
  expect(() => fits(long)).toThrow(/at most 20000 for the cron function/);
  expect(() => fits(parse({ ...on, [budgetKey]: "20000" }).runner)).not.toThrow();
  expect(() => fits(parse({}).runner)).not.toThrow();
  expect(parse({ ...on, [dbKey]: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT }).runner)
    .toMatchObject({ serviceDatabaseUrl: REMOTE_SVC, databaseCaCert: CA_CERT });
  expect(parse({ ...on, [dbKey]: `${LOCAL_SVC}?sslmode=disable` }).runner).not.toBeNull();
}

export const errorOf = (res: { body: unknown }) => apiErrorBodySchema.parse(res.body).error;
export function expectErr(res: { status: number; body: unknown }, status: number, code: string, details?: Record<string, unknown>) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  const err = errorOf(res);
  expect(err.code).toBe(code);
  if (details) expect(err.details).toMatchObject(details);
  return err;
}
export const tokenOf = (m: Pick<MemberSetup, "tenantId" | "actorId" | "sessionId">, clock: { now(): Date }) =>
  signDevToken(SECRET, m, clock, 3600);
type ApiCall = Omit<Call, "key"> & { key?: string | null };
export const api = (app: App, token?: string, prefix = "") => {
  const req = (m: string, p: string, opts: ApiCall = {}) => {
    const { key, ...rest } = opts;
    const fk = key === null ? undefined : (key ?? (m === "GET" || m === "DELETE" ? undefined : randomUUID()));
    return call(app, m, prefix + p, { ...(token ? { token } : {}), ...rest, ...(fk ? { key: fk } : {}) });
  };
  return {
    req, get: (p: string, o?: ApiCall) => req("GET", p, o),
    post: (p: string, body?: unknown, o?: ApiCall) => req("POST", p, { body, ...o }),
    put: (p: string, body?: unknown, o?: ApiCall) => req("PUT", p, { body, ...o }), del: (p: string, o?: ApiCall) => req("DELETE", p, o),
  };
};

export async function addResource(h: ApiHarness, tenantId: string,
  o: { stepMinutes?: number; schedule?: "monday" | "weekdays" | "allWeek" | "empty"; name?: string } = {}): Promise<string> {
  const id = randomUUID();
  const s = o.schedule ?? "monday";
  const days = s === "empty" ? [] : s === "allWeek" ? [1, 2, 3, 4, 5, 6, 7] : s === "weekdays" ? [1, 2, 3, 4, 5] : [1];
  const win = s === "allWeek" ? { startMinute: 0, endMinute: 1440 } : { startMinute: 540, endMinute: 1020 };
  const weekly = days.map((weekday) => ({ weekday, windows: [win] }));
  await h.fixture.service((tx) => tx.query(
    `INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,
       buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)
     VALUES ($1,$2,$3,'UTC',$4::jsonb,'[]'::jsonb,60,$5,0,0,0,20160)`,
    [tenantId, id, o.name ?? null, JSON.stringify(weekly), o.stepMinutes ?? 60]));
  return id;
}
type CronOpts = Parameters<typeof cronRoutes>[0];
export function cronSuite<T extends object>(spec: {
  path: string; killSwitch?: string; name?: string; summary: T; wrongPaths?: string[]; checkDefaults?: boolean;
  build?: (cfg: CronOpts) => { request(p: string, init?: RequestInit): Response | Promise<Response> };
}) {
  const secret = CRON_SECRET; const auth = `Bearer ${secret}`;
  const req = (cfg: Omit<CronOpts, "path" | "killSwitch" | "name">, a?: string, p = spec.path) => (spec.build ?? cronRoutes)({
      ...cfg, path: spec.path, ...(spec.killSwitch ? { killSwitch: spec.killSwitch } : {}), ...(spec.name ? { name: spec.name } : {}),
    }).request(p, a === undefined ? {} : { headers: { Authorization: a } });
  const stub = (fn: () => Promise<T>) => { const run = vi.fn(fn); return { runner: { run }, run }; };
  it("404 without secret, 401 on bad auth, 200 off/on, 503 hides error, 404 wrong paths", async () => {
    const s = stub(async () => spec.summary);
    expect((await req({ cronSecret: null, runner: s.runner }, auth)).status).toBe(404);
    for (const bad of [undefined, secret, `Bearer ${secret.slice(0, -1)}x`, `Bearer ${secret}x`, `bearer ${secret}`]) {
      const onError = vi.fn();
      const res = await req({ cronSecret: secret, runner: s.runner, onError }, bad);
      expect([res.status, res.headers.get("cache-control"), onError.mock.calls.length]).toEqual([401, "no-store", 0]);
    }
    const off = await req({ cronSecret: secret, runner: null }, auth);
    expect([off.status, off.headers.get("cache-control"), await off.json()])
      .toEqual([200, "no-store", { ran: false, reason: `${spec.killSwitch ?? "DELIVERY_WORKER"} is off` }]);
    const on = await req({ cronSecret: secret, runner: s.runner }, auth);
    expect([on.status, on.headers.get("cache-control"), await on.json(), s.run.mock.calls.length])
      .toEqual([200, "no-store", { ran: true, ...spec.summary }, 1]);
    const err = new Error("service pool went away"); const onError = vi.fn();
    const fail = await req({ cronSecret: secret, runner: stub(async () => { throw err; }).runner, onError }, auth);
    expect([fail.status, JSON.stringify(await fail.json()).includes("service pool went away")]).toEqual([503, false]);
    expect(onError).toHaveBeenCalledWith(err);
    for (const p of spec.wrongPaths ?? []) expect((await req({ cronSecret: secret, runner: s.runner }, auth, p)).status).toBe(404);
    if (spec.checkDefaults) {
      const def = cronRoutes({ cronSecret: secret, runner: null });
      const r = await def.request("/cron/delivery", { headers: { Authorization: auth } });
      expect([await r.json(), (await def.request(spec.path, { headers: { Authorization: auth } })).status])
        .toEqual([{ ran: false, reason: "DELIVERY_WORKER is off" }, 404]);
    }});
}
