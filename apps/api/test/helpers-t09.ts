import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { apiErrorBodySchema } from "@zs/contracts";
import { asService } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import type { ServiceRun } from "../src/cron-alerts.js";
import { createApiHarness, type ApiHarness, type HarnessOptions } from "./helpers.js";

export const API_DIR = fileURLToPath(new URL("..", import.meta.url));
export const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
export const CRON_SECRET = ["test", "cron", "c".repeat(32)].join("-");
export const RESEND_KEY = ["re", "test", "k".repeat(24)].join("_");
export const DB_PASSWORD = ["pw", "d".repeat(20)].join("-");
export const CA_CERT = ["-----BEGIN CERTIFICATE-----", "MIIBtest", "-----END CERTIFICATE-----"].join("\n");
export const MAIL_ENV = { OPS_ALERT_EMAIL: "ops@example.com", RESEND_API_KEY: RESEND_KEY, RESEND_FROM: "ZS Hub <alerts@hub.example>" };
export const CRON_AUTH = { headers: { Authorization: `Bearer ${CRON_SECRET}` } };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const omit = <T extends Record<string, string>>(o: T, k: string): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));
export const errOf = (res: { body: unknown }) => apiErrorBodySchema.parse(res.body).error;
export function expectErr(res: { status: number; body: unknown }, status: number, code?: string, details?: unknown) {
  expect(res.status, JSON.stringify(res.body).slice(0, 160)).toBe(status);
  const err = errOf(res);
  if (code) expect(err.code).toBe(code);
  if (details !== undefined) expect(err.details).toMatchObject(details as object);
  return err;
}
export async function expectReplay(fn: () => Promise<{ status: number; body: unknown }>, status: number) {
  const [a, b] = [await fn(), await fn()];
  expect([a.status, b.status, b.body]).toEqual([status, status, a.body]);
  return a;
}
export function envErr(fn: (e: Record<string, string | undefined>) => unknown, e: Record<string, string | undefined>): string {
  try { fn(e); } catch (err) { return (err as Error).message; }
  throw new Error("expected environment parse failure");
}
export function expectEnvErrors(
  parse: (e: Record<string, string | undefined>) => unknown,
  cases: ReadonlyArray<readonly [Record<string, string | undefined>, RegExp]>,
) { for (const [env, re] of cases) expect(envErr(parse, env)).toMatch(re); }
export const callAt = (fn: ReturnType<typeof vi.fn>, i = 0) => fn.mock.calls[i] as unknown as [string, RequestInit];
export const mailBody = (fn: ReturnType<typeof vi.fn>, i = 0) => JSON.parse(String(callAt(fn, i)[1].body));
export const okMail = () => vi.fn(async () => new Response('{"id":"em_1"}', { status: 200 }));
export const qRows = async <T extends object>(
  pool: { query: (sql: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }, sql: string, p?: unknown[],
) => (await pool.query(sql, p)).rows as T[];
export function useDb(withFixture = true, timeout?: number) {
  const s = { db: null as unknown as TestDatabase, fx: null as unknown as TwoTenantFixture };
  beforeAll(async () => {
    s.db = await createTestDatabase();
    if (withFixture) s.fx = await createTwoTenantFixture(s.db);
  }, timeout);
  afterAll(async () => { await s.db?.close(); });
  return s;
}
export function useApi(opts: HarnessOptions = {}, timeout?: number) {
  const s = { h: null as unknown as ApiHarness };
  beforeAll(async () => { s.h = await createApiHarness(opts); }, timeout);
  afterAll(async () => { await s.h?.close(); });
  return s;
}
export function useCronDb(onBeforeEach?: () => void) {
  const s = useDb(false);
  const meta = { serviceUrl: "" };
  beforeAll(() => { const u = new URL(s.db.url); u.username = "zs_service"; u.password = ""; meta.serviceUrl = u.href; });
  const service: ServiceRun = (work) => asService(s.db.pool, work);
  const rows = async () => (await s.db.pool.query("SELECT * FROM cron_alerts ORDER BY job")).rows;
  const clear = () => s.db.pool.query("DELETE FROM cron_alerts");
  beforeEach(async () => { await clear(); onBeforeEach?.(); });
  return { state: { get database() { return s.db; }, get serviceUrl() { return meta.serviceUrl; } }, service, rows, clear };
}
export async function addMemberRow(fx: TwoTenantFixture, tid: string, role: "owner" | "staff", at: Date | string) {
  const uid = randomUUID();
  await fx.service((tx) => tx.query(
    "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    [tid, randomUUID(), `${role}-${uid.slice(0, 8)}@example.com`, uid, role, at]));
  return uid;
}
export async function addAllWeekResource(fx: TwoTenantFixture, tid: string, name: string | null, s: number, e: number, horizon = 20160) {
  const id = randomUUID();
  const weekly = JSON.stringify([1, 2, 3, 4, 5, 6, 7].map((w) => ({ weekday: w, windows: [{ startMinute: s, endMinute: e }] })));
  await fx.service((tx) => tx.query(
    "INSERT INTO booking_resources (tenant_id,id,name,time_zone,weekly,overrides,slot_length_minutes,slot_step_minutes,"
    + "buffer_before_minutes,buffer_after_minutes,minimum_notice_minutes,booking_horizon_minutes)"
    + " VALUES ($1,$2,$3,'UTC',$4::jsonb,'[]'::jsonb,60,60,0,0,0,$5)", [tid, id, name, weekly, horizon]));
  return id;
}
export async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return { dir, close: () => rm(dir, { recursive: true, force: true }) };
}
export function spawnTsx(script: string, env: Record<string, string>, args: string[] = []) {
  const child = spawn(TSX, [script, ...args], {
    cwd: API_DIR, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let [output, exitCode, onChange] = ["", null as number | null, () => {}];
  const append = (c: Buffer) => { output += c.toString(); onChange(); };
  child.stdout?.on("data", append); child.stderr?.on("data", append);
  const exited = once(child, "exit").then(([code]) => { exitCode = code ?? -1; onChange(); return exitCode; });
  child.on("error", (err) => { output += `\nspawn error: ${err.message}`; exitCode ??= -1; onChange(); });
  return { child, output: () => output, exitedCode: () => exitCode, exited, watch: (fn: () => void) => { onChange = fn; } };
}
