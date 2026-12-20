// Document intake sweep (document-intake.md DL-16): env parse, cron route, and real DB runs.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import type { SiteObjectStore } from "@zs/contracts";
import {
  createDocumentIntakeSession, createFakeDoclingPort, createMemorySiteStore, intakeFilePath,
  mapError, runDocumentIntakeWorker, SiteStoreUnavailable,
} from "@zs/core";
import { createCronAlertsOnPool, listOpenCronAlerts } from "../src/cron-alerts.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { parseIntakeSweepEnv } from "../src/intake-sweep/config.js";
import { createIntakeSweepRunner } from "../src/intake-sweep/runner.js";
import { startIntakeSweep } from "../src/intake-sweep/start.js";
import { createIntakeFileStore } from "../src/intake-sweep/store.js";
import { CA_CERT, checkBadEnv, CRON_SECRET, cronSuite, REMOTE_SVC } from "./api-test-kit.js";
const DAY = 86_400_000, PATH = "/cron/intake-sweep", authed = { headers: { Authorization: `Bearer ${CRON_SECRET}` } };
const BASE: Record<string, string | undefined> = {
  CRON_SECRET, INTAKE_SWEEP_WORKER: "on", INTAKE_SWEEP_DATABASE_URL: "postgres://app:pw@127.0.0.1:55432/postgres",
  INTAKE_SWEEP_SERVICE_DATABASE_URL: "postgres://svc:pw@127.0.0.1:55432/postgres", R2_ENDPOINT: "https://account.r2.cloudflarestorage.com",
  R2_BUCKET: "zs-sites", R2_ACCESS_KEY_ID: "access-key-id", R2_SECRET_ACCESS_KEY: "secret-access-key-value",
};
const env = (extra: Record<string, string | undefined> = {}) => parseIntakeSweepEnv({ ...BASE, ...extra });
type CronCfg = Pick<Parameters<typeof cronRoutes>[0], "cronSecret" | "runner" | "onError" | "alerts">;
const cronApp = (c: CronCfg) => cronRoutes({ ...c, path: PATH, killSwitch: "INTAKE_SWEEP_WORKER", name: "Intake sweep" });
const okRunner = (due0: number, ms: number, batch: number) => {
  const s = { due: due0, at: 0, asks: [] as number[] };
  const sweep = { async sweepFiles(n: number) { s.asks.push(n); s.at += ms; const d = Math.min(n, s.due); s.due -= d; return d; } };
  return { s, runner: createIntakeSweepRunner({ sweep, batch, budgetMs: 10_000, now: () => s.at }) };
};

describe("parseIntakeSweepEnv", () => {
  it("handles off switch, defaults, overrides, pinned CA and invalid env without leaking secrets", () => {
    expect(parseIntakeSweepEnv({})).toEqual({ runner: null, cronSecret: null });
    expect([parseIntakeSweepEnv({ INTAKE_SWEEP_WORKER: "off", CRON_SECRET }).runner, parseIntakeSweepEnv({ CRON_SECRET }).cronSecret])
      .toEqual([null, CRON_SECRET]);
    expect(env()).toEqual({
      cronSecret: CRON_SECRET,
      runner: {
        runtimeDatabaseUrl: BASE.INTAKE_SWEEP_DATABASE_URL, serviceDatabaseUrl: BASE.INTAKE_SWEEP_SERVICE_DATABASE_URL,
        databaseCaCert: undefined, batch: 50, runBudgetMs: 10_000,
        r2: { endpoint: BASE.R2_ENDPOINT, bucket: "zs-sites", accessKeyId: "access-key-id", secretAccessKey: "secret-access-key-value" },
      },
    });
    expect(env({ INTAKE_SWEEP_BATCH: "200", INTAKE_SWEEP_RUN_BUDGET_MS: "15000" }).runner)
      .toMatchObject({ batch: 200, runBudgetMs: 15_000 });
    expect(env({ INTAKE_SWEEP_DATABASE_URL: REMOTE_SVC, DATABASE_CA_CERT: CA_CERT }).runner?.databaseCaCert).toBe(CA_CERT);
    checkBadEnv(parseIntakeSweepEnv, {}, [[{ INTAKE_SWEEP_WORKER: "yes" }, /on or off/], [{ INTAKE_SWEEP_WORKER: "ON" }, /on or off/]]);
    checkBadEnv(parseIntakeSweepEnv, BASE, [
      ...["0", "201", "-1", "1.5", "many"].map((v) => [{ INTAKE_SWEEP_BATCH: v }, /INTAKE_SWEEP_BATCH/] as const),
      ...["999", "15001", "0", "soon"].map((v) => [{ INTAKE_SWEEP_RUN_BUDGET_MS: v }, /RUN_BUDGET_MS/] as const),
      [{ R2_BUCKET: undefined }, /R2_BUCKET/], [{ INTAKE_SWEEP_SERVICE_DATABASE_URL: undefined }, /SERVICE_DATABASE_URL/],
      [{ R2_ENDPOINT: "http://account.r2.example" }, /R2_ENDPOINT/], [{ CRON_SECRET: "short" }, /at least 32/],
      [{ CRON_SECRET: "replace-with-a-cron-secret-of-32-or-more-chars" }, /placeholder/],
      [{ INTAKE_SWEEP_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*INTAKE_SWEEP_DATABASE_URL/],
      [{ INTAKE_SWEEP_SERVICE_DATABASE_URL: REMOTE_SVC }, /DATABASE_CA_CERT.*SERVICE_DATABASE_URL/],
      [{ INTAKE_SWEEP_DATABASE_URL: `${REMOTE_SVC}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT }, /query string/],
      [{ R2_ACCESS_KEY_ID: undefined }, /R2_ACCESS_KEY_ID/],
    ], ["secret-access-key-value"]);
  });
});

describe("GET /cron/intake-sweep & runner", () => {
  cronSuite({ path: PATH, killSwitch: "INTAKE_SWEEP_WORKER", name: "Intake sweep", summary: { removed: 3, batch: 7, stopped: "empty" } });
  it("refuses POST, stops by batch/empty/budget, and propagates sweep errors", async () => {
    const { s, runner } = okRunner(3, 0, 7), app = cronApp({ cronSecret: CRON_SECRET, runner });
    expect((await app.request(PATH, { method: "POST", ...authed })).status).toBe(404);
    const ok = await app.request(PATH, authed);
    expect([ok.status, await ok.json(), s.asks]).toEqual([200, { ran: true, removed: 3, batch: 7, stopped: "empty" }, [1, 1, 1, 1]]);
    for (const [due, ms, batch, expected, asks] of [
      [100, 10, 12, { removed: 12, batch: 12, stopped: "batch" }, 12], [7, 10, 50, { removed: 7, batch: 50, stopped: "empty" }, 8],
      [0, 10, 50, { removed: 0, batch: 50, stopped: "empty" }, 1], [1000, 4000, 200, { removed: 3, batch: 200, stopped: "budget" }, 3],
    ] as const) {
      const r = okRunner(due, ms, batch);
      expect([await r.runner.run(), r.s.asks]).toEqual([expected, Array(asks).fill(1)]);
    }
    const sweep = { async sweepFiles() { throw new Error("R2 delete failed with status 500"); } };
    await expect(createIntakeSweepRunner({ sweep, batch: 50, budgetMs: 10_000, now: () => 0 }).run()).rejects.toThrow(/status 500/);
  });
});

describe("vercel-intake-sweep listener & file store (ZSB-17)", () => {
  const saved = new Map<string, string | undefined>();
  const NAMES = ["CRON_SECRET", "INTAKE_SWEEP_WORKER", "INTAKE_SWEEP_SERVICE_DATABASE_URL", "OPS_ALERT_EMAIL"];
  let server: Server, origin: string;
  beforeAll(async () => {
    for (const n of NAMES) { saved.set(n, process.env[n]); delete process.env[n]; }
    process.env.CRON_SECRET = CRON_SECRET;
    server = createServer((await import("../src/vercel-intake-sweep.js")).default);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  it("answers only GET /cron/intake-sweep with bearer (off by default) and handles file store CRUD/errors", async () => {
    expect([(await fetch(`${origin}${PATH}`)).status,
      (await fetch(`${origin}${PATH}`, { headers: { Authorization: "Bearer wrong" } })).status,
      (await fetch(`${origin}/cron/other`, authed)).status]).toEqual([401, 401, 404]);
    const off = await fetch(`${origin}${PATH}`, authed);
    expect([off.status, await off.json()]).toEqual([200, { ran: false, reason: "INTAKE_SWEEP_WORKER is off" }]);
    const objects = createMemorySiteStore(), files = createIntakeFileStore(objects);
    const path = intakeFilePath(randomUUID(), randomUUID(), "a".repeat(64));
    await files.put(path, new Uint8Array([37, 80, 68, 70]));
    expect([await files.read(path), (await objects.get(path))?.contentType, await files.read(`${path}.missing`)])
      .toEqual([new Uint8Array([37, 80, 68, 70]), "application/pdf", null]);
    await files.delete(path); expect(objects.keys()).toEqual([]); await files.delete(path);
    const down = new Error("R2 down"), fail = async () => { throw down; };
    const bf = createIntakeFileStore({ ...createMemorySiteStore(), put: fail, get: fail, delete: fail });
    const p2 = intakeFilePath(randomUUID(), randomUUID(), "b".repeat(64));
    await expect(bf.put(p2, new Uint8Array([37]))).rejects.toMatchObject({ name: "SiteStoreUnavailable", cause: down });
    await expect(bf.read(p2)).rejects.toMatchObject({ name: "SiteStoreUnavailable", cause: down });
    expect(mapError(new SiteStoreUnavailable()).status).toBe(503);
    await expect(bf.delete(p2)).rejects.toBe(down);
  });
});

describe("real sweeps against the test database", () => {
  let db: TestDatabase, fx: TwoTenantFixture, owner: string, now = Date.parse("2026-10-24T09:00:00.000Z");
  const START = now, clock = { now: () => new Date(now) }, objects = createMemorySiteStore(), port = createFakeDoclingPort();
  const closers: Array<() => Promise<void>> = [];
  const login = (u: string) => { const url = new URL(db.url); url.username = u; url.password = ""; return url.href; };
  const sweepEnv = (batch: number) => env({
    INTAKE_SWEEP_DATABASE_URL: login("zs_runtime"), INTAKE_SWEEP_SERVICE_DATABASE_URL: login("zs_service"),
    INTAKE_SWEEP_BATCH: String(batch),
  }).runner!;
  const sweepApp = async (batch: number, store: SiteObjectStore = objects) => {
    const s = await startIntakeSweep(sweepEnv(batch), { clock, generateId: randomUUID, objects: store });
    closers.push(s.close);
    return cronApp({
      cronSecret: CRON_SECRET, runner: s.runner, alerts: createCronAlertsOnPool(s.servicePool, { now: () => new Date() }, {}),
    });
  };
  const runSweep = async (app: Awaited<ReturnType<typeof sweepApp>>) => {
    const r = await app.request(PATH, authed); return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  const unmarked = async () => (await db.pool.query("SELECT 1 FROM document_intake_jobs WHERE file_deleted_at IS NULL")).rowCount;
  const openAlerts = () => listOpenCronAlerts((w) => asService(db.pool, w));
  async function endedJob() {
    const b = new Uint8Array(400).fill(32);
    b.set(new TextEncoder().encode("%PDF-1.4\n")); b.set(new TextEncoder().encode(`\n% ${randomUUID()}\n%%EOF`), 340);
    const intake = createDocumentIntakeSession({ db: db.db, clock, generateId: randomUUID }, { store: createIntakeFileStore(objects) });
    const q = await intake.forMember({ tenantId: fx.a.tenantId, actorId: owner })
      .upload({ bytes: b, filename: "prices.pdf", contentType: "application/pdf" }, randomUUID());
    expect((await runDocumentIntakeWorker({ api: intake.worker, port }))?.job.id).toBe(q.jobId);
    await intake.forMember({ tenantId: fx.a.tenantId, actorId: owner }).discard(q.jobId, randomUUID());
    const [row] = (await db.pool.query<{ file_sha256: string }>(
      "SELECT file_sha256 FROM document_intake_jobs WHERE tenant_id=$1 AND id=$2", [fx.a.tenantId, q.jobId])).rows;
    return intakeFilePath(fx.a.tenantId, q.jobId, row!.file_sha256);
  }
  beforeAll(async () => {
    db = await createTestDatabase(); fx = await createTwoTenantFixture(db); owner = randomUUID();
    await asService(db.servicePool, (tx) => tx.query(
      "INSERT INTO tenant_members (tenant_id,id,email,user_id,role,created_at,updated_at) VALUES ($1,$2,$3,$4,'owner',$5,$5)",
      [fx.a.tenantId, randomUUID(), "owner@example.com", owner, new Date(START)]));
  }, 60_000);
  afterAll(async () => { await Promise.all(closers.map((c) => c())); await db?.close(); });
  it("deletes PDFs after 30 days in bounded batches, handles overlap/flaky alerts, and refuses privileged login", async () => {
    const paths = [await endedJob(), await endedJob(), await endedJob()], app2 = await sweepApp(2);
    expect(paths.every((p) => objects.keys().includes(p))).toBe(true);
    now = START + 29 * DAY;
    expect([await runSweep(app2), objects.keys().length])
      .toEqual([{ status: 200, body: { ran: true, removed: 0, batch: 2, stopped: "empty" } }, 3]);
    now = START + 31 * DAY;
    expect([await runSweep(app2), objects.keys().length])
      .toEqual([{ status: 200, body: { ran: true, removed: 2, batch: 2, stopped: "batch" } }, 1]);
    expect([await runSweep(app2), await runSweep(app2), objects.keys(), await unmarked()]).toEqual([
      { status: 200, body: { ran: true, removed: 1, batch: 2, stopped: "empty" } },
      { status: 200, body: { ran: true, removed: 0, batch: 2, stopped: "empty" } }, [], 0,
    ]);
    const p1 = await endedJob(); now += 31 * DAY;
    const app50 = await sweepApp(50), both = await Promise.all([runSweep(app50), runSweep(app50)]);
    expect(both.map((a) => a.status)).toEqual([200, 200]);
    expect(both.reduce((sum, a) => sum + (a.body.removed as number), 0)).toBeGreaterThanOrEqual(1);
    expect([objects.keys().includes(p1), await runSweep(app50)])
      .toEqual([false, expect.objectContaining({ status: 200, body: expect.objectContaining({ removed: 0 }) })]);
    const p2 = await endedJob(); now += 31 * DAY;
    let broken = true;
    const fApp = await sweepApp(50, {
      get: (k) => objects.get(k), head: (k) => objects.head(k), put: (k, b, o) => objects.put(k, b, o),
      delete: async (k) => { if (broken) throw new Error("R2 delete failed with status 500"); await objects.delete(k); },
    });
    expect([(await runSweep(fApp)).status, objects.keys().includes(p2), await unmarked(), (await openAlerts()).map((a) => a.job)])
      .toEqual([503, true, 1, ["intake-sweep"]]);
    broken = false; await new Promise((r) => setTimeout(r, 15));
    expect([await runSweep(fApp), objects.keys().includes(p2), await unmarked(), await openAlerts()])
      .toEqual([{ status: 200, body: { ran: true, removed: 1, batch: 50, stopped: "empty" } }, false, 0, []]);
    await expect(startIntakeSweep({ ...sweepEnv(50), runtimeDatabaseUrl: db.url }, { clock, generateId: randomUUID, objects }))
      .rejects.toThrow();
  }, 60_000);
});
