// Scheduled follow-up runner (G-13, G-16, G-18..G-20, PL-26): env, /cron/followup, Postgres scheduling, templated wiring.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createFakeFollowUpModel, createFollowUpAgent, createSession, createTemplateSession, followUpRunId,
  scheduledRunKey, setGlobalAgentSwitch, signBookingKey, type FollowUpAgent,
} from "@zs/core";
import { asService, type Transaction } from "@zs/db";
import { createTestDatabase, createTwoTenantFixture } from "@zs/db/testing";
import { PLACEHOLDER_BOOKING_KEY_SECRET } from "../src/config.js";
import { parseFollowUpEnv, PLACEHOLDER_CRON_SECRET } from "../src/followup/config.js";
import { startFollowUpRunner } from "../src/followup/start.js";
import { followUpCronRoutes } from "../src/followup/cron.js";
import { createScheduledFollowUps, type ScheduledFollowUpReport, type ScheduledFollowUps } from "../src/followup/runner.js";
import { call, KEY_SECRET, NOW, provisionPage, type PageSetup, type TenantSetup } from "./helpers.js";
import { addAllWeekResource, addMemberRow, CA_CERT, CRON_SECRET, DB_PASSWORD, envErr, expectEnvErrors, omit, useApi }
  from "./helpers-t09.js";
const [LOCAL_RT, LOCAL_SVC] = ["postgres://zs_runtime@127.0.0.1:55432/postgres", "postgres://postgres@127.0.0.1:55432/postgres"];
const [HOUR, REMOTE_DB] = [3_600_000, `postgres://postgres:${DB_PASSWORD}@db.abcd.supabase.co:5432/postgres`];
const [CEREBRAS_KEY, DEEPSEEK_KEY] = [["csk", "e".repeat(24)].join("-"), ["sk", "f".repeat(24)].join("-")];
const ON: Record<string, string> = { FOLLOWUP_AGENT: "on", FOLLOWUP_DATABASE_URL: LOCAL_RT,
  FOLLOWUP_SERVICE_DATABASE_URL: LOCAL_SVC, AGENT_MODEL_PERSONAL_DATA: "fake" };
const [errOf, pe] = [(e: Record<string, string | undefined>) => envErr(parseFollowUpEnv, e), parseFollowUpEnv];
type EnvCase = [Record<string, string | undefined>, RegExp];
describe("parseFollowUpEnv and GET /cron/followup", () => {
  it("parses defaults, validates AGENT_TEMPLATED/lanes/loopback/stall/TLS/tuning/CRON_SECRET, serves /cron/followup", async () => {
    const offCfg = { runner: null, cronSecret: null };
    expect([pe({}), pe({ FOLLOWUP_AGENT: "off", FOLLOWUP_MODEL: "gpt", FOLLOWUP_DATABASE_URL: "bad" }),
      pe({ CRON_SECRET })]).toEqual([offCfg, offCfg, { runner: null, cronSecret: CRON_SECRET }]);
    expect(pe({ ...ON, CRON_SECRET })).toEqual({ cronSecret: CRON_SECRET, runner: {
      runtimeDatabaseUrl: LOCAL_RT, serviceDatabaseUrl: LOCAL_SVC, databaseCaCert: undefined, personalData: { provider: "fake" },
      noPersonalData: null, stallAfterMs: 900_000, slotMinutes: 60, maxCandidatesPerRun: 3, modelTimeoutMs: 5_000,
      budgetMs: 20_000, intervalMs: 300_000, templated: null } });
    for (const v of ["ON", "true", "1", "yes", ""])
      expect(() => pe({ ...ON, FOLLOWUP_AGENT: v })).toThrow(/FOLLOWUP_AGENT must be on or off/);
    const T = { ...ON, AGENT_TEMPLATED: "on", PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_BASE_URL: "https://book.example.test//" };
    const { AGENT_MODEL_PERSONAL_DATA: _l, ...rest } = ON;
    const [lane, np] = [{ ...ON, AGENT_MODEL_PERSONAL_DATA: "cerebras" }, { ...ON, AGENT_MODEL_NO_PERSONAL_DATA: "deepseek" }];
    expect([pe(ON).runner?.templated, pe({ ...ON, AGENT_TEMPLATED: "off", PUBLIC_BOOKING_KEY_SECRET: "short" }).runner?.templated,
      pe(T).runner?.templated, pe({ ...T, PUBLIC_BASE_URL: "http://localhost:8787", AGENT_TEMPLATED_MAX_CANDIDATES: "1000" })
        .runner?.templated, pe({ ...rest, FOLLOWUP_MODEL: "fake" }).runner?.personalData,
      pe({ ...lane, CEREBRAS_API_KEY: CEREBRAS_KEY }).runner?.personalData,
      pe({ ...np, DEEPSEEK_API_KEY: DEEPSEEK_KEY }).runner?.noPersonalData,
      pe({ ...ON, AGENT_MODEL_NO_PERSONAL_DATA: "fake" }).runner?.noPersonalData,
      pe({ ...ON, FOLLOWUP_DATABASE_URL: REMOTE_DB, FOLLOWUP_SERVICE_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: CA_CERT,
        AGENT_MODEL_PERSONAL_DATA: "cerebras", CEREBRAS_API_KEY: CEREBRAS_KEY }).runner?.personalData.provider,
      pe({ ...ON, AGENT_STALL_AFTER_MS: "120000" }).runner?.stallAfterMs,
      pe({ ...ON, FOLLOWUP_MAX_CANDIDATES: "4" }).runner?.maxCandidatesPerRun,
      pe({ ...ON, AGENT_STALL_AFTER_MS: "60000" }).runner !== null]).toEqual([
      null, null, { bookingKeySecret: KEY_SECRET, publicBaseUrl: "https://book.example.test", maxCandidatesPerRun: 20 },
      { bookingKeySecret: KEY_SECRET, publicBaseUrl: "http://localhost:8787", maxCandidatesPerRun: 1000 },
      { provider: "fake" }, { provider: "cerebras", apiKey: CEREBRAS_KEY, model: "gpt-oss-120b" },
      { provider: "deepseek", apiKey: DEEPSEEK_KEY, model: "deepseek-flash" }, { provider: "fake" }, "cerebras", 120_000, 4, true,
    ]);
    const bad: EnvCase[] = [
      ...["FOLLOWUP_DATABASE_URL", "FOLLOWUP_SERVICE_DATABASE_URL", "AGENT_MODEL_PERSONAL_DATA"]
        .map((k): EnvCase => [omit(ON, k), new RegExp(`Invalid environment: .*${k}`)]),
      [{ ...ON, AGENT_TEMPLATED: "yes" }, /AGENT_TEMPLATED/], [omit(T, "PUBLIC_BOOKING_KEY_SECRET"), /PUBLIC_BOOKING_KEY_SECRET/],
      [{ ...T, PUBLIC_BOOKING_KEY_SECRET: "short" }, /at least 32 characters/],
      [{ ...T, PUBLIC_BOOKING_KEY_SECRET: PLACEHOLDER_BOOKING_KEY_SECRET }, /PUBLIC_BOOKING_KEY_SECRET.*placeholder/],
      [omit(T, "PUBLIC_BASE_URL"), /PUBLIC_BASE_URL/], [{ ...T, PUBLIC_BASE_URL: "ftp://book.example.test" }, /PUBLIC_BASE_URL/],
      [{ ...T, PUBLIC_BASE_URL: "not a url" }, /PUBLIC_BASE_URL/],
      ...["0", "1001", "2.5"].map((v): EnvCase => [{ ...T, AGENT_TEMPLATED_MAX_CANDIDATES: v }, /AGENT_TEMPLATED_MAX_CANDIDATES/]),
      [{ ...rest, FOLLOWUP_MODEL: "fake", AGENT_MODEL_PERSONAL_DATA: "cerebras", CEREBRAS_API_KEY: CEREBRAS_KEY }, /disagree/],
      [lane, /CEREBRAS_API_KEY is required/], [np, /DEEPSEEK_API_KEY is required/],
      [{ ...lane, CEREBRAS_API_KEY: CEREBRAS_KEY, CEREBRAS_MODEL: "gpt-unpriced" }, /CEREBRAS_MODEL=gpt-unpriced has no price/],
      [{ ...np, DEEPSEEK_API_KEY: DEEPSEEK_KEY, DEEPSEEK_MODEL: "deepseek-unpriced" }, /has no price/],
      [{ ...ON, AGENT_MODEL_NO_PERSONAL_DATA: "cerebras", CEREBRAS_API_KEY: CEREBRAS_KEY }, /takes fake or deepseek/],
      ...(["AGENT_MODEL_PERSONAL_DATA", "FOLLOWUP_MODEL"] as const).flatMap((n): EnvCase[] => [
        [{ ...rest, [n]: "deepseek", DEEPSEEK_API_KEY: DEEPSEEK_KEY }, new RegExp(`${n}: DeepSeek cannot serve the personal-data lane`)],
        ...["anthropic", "openai", "FAKE", ""].map((v): EnvCase => [{ ...rest, [n]: v },
          new RegExp(`${n}: the personal-data lane takes fake or cerebras|AGENT_MODEL_PERSONAL_DATA is required`)]),
      ]),
      [{ ...ON, FOLLOWUP_SERVICE_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: CA_CERT }, /loopback databases/],
      [{ ...ON, FOLLOWUP_DATABASE_URL: REMOTE_DB, DATABASE_CA_CERT: CA_CERT }, /loopback databases/],
      [{ ...ON, FOLLOWUP_RUN_BUDGET_MS: "60000", AGENT_STALL_AFTER_MS: "60000" }, /AGENT_STALL_AFTER_MS must exceed/],
      [{ ...ON, AGENT_STALL_AFTER_MS: "59999" }, /AGENT_STALL_AFTER_MS/],
      [{ ...ON, FOLLOWUP_DATABASE_URL: REMOTE_DB }, /DATABASE_CA_CERT is required when FOLLOWUP_DATABASE_URL/],
      [{ ...ON, FOLLOWUP_SERVICE_DATABASE_URL: `${REMOTE_DB}?sslmode=disable`, DATABASE_CA_CERT: CA_CERT },
        /must not carry a query string/],
      [{ ...ON, FOLLOWUP_MAX_CANDIDATES: "5", FOLLOWUP_MODEL_TIMEOUT_MS: "5000", FOLLOWUP_RUN_BUDGET_MS: "20000" }, /must fit/],
      ...([["FOLLOWUP_SLOT_MINUTES", "4"], ["FOLLOWUP_SLOT_MINUTES", "1441"], ["FOLLOWUP_MAX_CANDIDATES", "0"],
        ["FOLLOWUP_MODEL_TIMEOUT_MS", "999"], ["FOLLOWUP_RUN_BUDGET_MS", "600001"], ["FOLLOWUP_INTERVAL_MS", "1.5"]] as const)
        .map(([k, v]): EnvCase => [{ ...ON, [k]: v }, new RegExp(k)]),
      [{ CRON_SECRET: "short" }, /CRON_SECRET must be at least 32/], [{ ...ON, CRON_SECRET: PLACEHOLDER_CRON_SECRET }, /placeholder/],
    ];
    expectEnvErrors(parseFollowUpEnv, bad);
    expect([errOf({ ...T, PUBLIC_BASE_URL: "nope" }).includes(KEY_SECRET),
      errOf({ ...lane, CEREBRAS_API_KEY: CEREBRAS_KEY, CEREBRAS_MODEL: "gpt-unpriced" }).includes(CEREBRAS_KEY)]).toEqual([false, false]);
    const sum = { slot: "2026-10-20T12:00:00.000Z", globalKilled: false, due: 1, finished: 1,
      drafted: 1, skipped: 0, stopped: 0, errors: 0, budgetSpent: false, resumed: 0, stalled: 0 };
    const r = (run: ScheduledFollowUps["run"]): ScheduledFollowUps => ({ run });
    const g = (app: ReturnType<typeof followUpCronRoutes>, auth?: string) =>
      app.request("/cron/followup", auth ? { headers: { Authorization: auth } } : {});
    let calls = 0;
    const okApp = followUpCronRoutes({ cronSecret: CRON_SECRET, runner: r(async () => { calls += 1; return sum; }) });
    expect((await g(followUpCronRoutes({ cronSecret: null, runner: r(async () => sum) }), `Bearer ${CRON_SECRET}`)).status).toBe(404);
    for (const h of [undefined, CRON_SECRET, `Bearer ${CRON_SECRET}x`, `Basic ${CRON_SECRET}`])
      expect((await g(okApp, h)).status, String(h)).toBe(401);
    const off = await g(followUpCronRoutes({ cronSecret: CRON_SECRET, runner: null }), `Bearer ${CRON_SECRET}`);
    const ok = await g(okApp, `Bearer ${CRON_SECRET}`);
    const errors: unknown[] = [];
    const failR = await g(followUpCronRoutes({ cronSecret: CRON_SECRET, runner: r(async () => { throw new Error("db down"); }),
      onError: (e) => errors.push(e) }), `Bearer ${CRON_SECRET}`);
    expect([calls, off.status, await off.json(), ok.status, ok.headers.get("Cache-Control"), await ok.json(),
      failR.status, ((await failR.json()) as { error: { code: string } }).error.code, errors.length])
      .toEqual([1, 200, { ran: false, reason: "FOLLOWUP_AGENT is off" }, 200, "no-store", { ran: true, ...sum }, 503, "Unavailable", 1]);
  });
});
describe("scheduled runs and templated wiring against Postgres (G-13, G-16, G-19, G-20, PL-26)", () => {
  let [now, booked] = [Date.parse(NOW), 0]; const clk = { now: () => new Date(now) };
  const api = useApi({ clock: clk, publicIntake: { keySecrets: { current: KEY_SECRET }, clientIp: { header: "x-real-ip" } } });
  let [model, agent]: [ReturnType<typeof createFakeFollowUpModel>, FollowUpAgent] = [] as never;
  const pages = new Map<string, { page: PageSetup; calendarId: string }>();
  const svc = <T>(w: (tx: Transaction) => Promise<T>) => asService(api.h.database.servicePool, w);
  const sched = (o: { agent?: Pick<FollowUpAgent, "runScheduled" | "stallRun" | "takeStep">; stallAfterMs?: number;
    budgetMs?: number; perTenantMs?: number; report?: (e: ScheduledFollowUpReport) => void } = {}) =>
    createScheduledFollowUps({ service: svc, agent: o.agent ?? agent, clock: clk, slotMinutes: 60,
      budgetMs: o.budgetMs ?? 20_000, stallAfterMs: o.stallAfterMs ?? 900_000, perTenantMs: o.perTenantMs ?? 1_000,
      ...(o.report ? { report: o.report } : {}) });
  const inq = async (t: TenantSetup, name: string) => {
    const { page, calendarId } = pages.get(t.tenantId)!;
    const res = await call(api.h.app, "POST", `/public/v1/pages/${page.key}/requests`, {
      key: randomUUID(), headers: { "X-Real-IP": "203.0.113.7" },
      body: { resourceId: calendarId, startsAt: new Date(Math.ceil(now / HOUR) * HOUR + (48 + booked++) * HOUR).toISOString(), name,
        email: `${name.split(" ")[0]!.toLowerCase()}.${randomUUID().slice(0, 8)}@haldenrowe.example`, phone: null,
        notes: "Can you resize a ring?", consent: { email: false, sms: false }, disclosureVersion: "v1", channel: "widget", website: "" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const enable = (t: TenantSetup, o: { maxDraftsPerDay?: number; quiet?: [number, number] } = {}) => svc((tx) => tx.query(
    "INSERT INTO agent_settings (tenant_id,enabled,max_drafts_per_day,quiet_start_minute,quiet_end_minute,updated_at)"
    + " VALUES ($1,true,$2,$3,$4,$5) ON CONFLICT (tenant_id,agent_kind) DO UPDATE SET enabled=true,max_drafts_per_day=$2,"
    + "quiet_start_minute=$3,quiet_end_minute=$4,killed_at=NULL,killed_by=NULL,kill_note=NULL,"
    + "revision=agent_settings.revision+1,updated_at=$5",
    [t.tenantId, o.maxDraftsPerDay ?? 10, o.quiet?.[0] ?? 1260, o.quiet?.[1] ?? 480, new Date(now)]));
  const runsOf = async (t: TenantSetup) => (await svc((tx) => tx.query<{
    id: string; requested_by: string | null; status: string; drafted: number; stop_reason: string | null;
  }>("SELECT id,requested_by,status,drafted,stop_reason FROM agent_runs WHERE tenant_id=$1 ORDER BY started_at,id", [t.tenantId]))).rows;
  beforeAll(async () => {
    const { h } = api;
    for (const t of [h.a, h.b]) {
      const calendarId = await addAllWeekResource(h.fixture, t.tenantId, "Fitting room", 0, 1440);
      pages.set(t.tenantId, { page: await provisionPage(h, t, { resourceIds: [calendarId] }), calendarId });
    }
    model = createFakeFollowUpModel();
    agent = createFollowUpAgent({ db: h.database.db, clock: clk, generateId: randomUUID }, { model, maxCandidatesPerRun: 3 });
  });
  it("enforces enable/slot/switches/daily-cap/LRU/budget/fault-isolation/stall cleanup", async () => {
    const { h } = api;
    await inq(h.a, "Mira Rowe"); await inq(h.b, "Tomas Halden"); await enable(h.a); now += 28 * HOUR;
    const sum = await sched().run();
    expect(sum).toEqual({ slot: "2026-10-20T12:00:00.000Z", globalKilled: false, due: 1, finished: 1, drafted: 1,
      skipped: 0, stopped: 0, errors: 0, budgetSpent: false, resumed: 0, stalled: 0, templated: {} });
    expect([(await runsOf(h.a))[0], await runsOf(h.b), model.prompts.map((p) => p.customerName),
      (await svc((tx) => tx.query("SELECT status, action_type FROM approvals WHERE tenant_id=$1", [h.a.tenantId]))).rows,
      (await svc((tx) => tx.query("SELECT 1 FROM outbox WHERE event_type='message.send_requested' AND tenant_id=ANY($1::uuid[])"
        + " AND NOT (payload->>'purpose'='transactional' AND payload->>'body' LIKE '%/manage/zsm1_%')",
      [[h.a.tenantId, h.b.tenantId]]))).rows]).toMatchObject([
      { id: followUpRunId(h.a.tenantId, scheduledRunKey(sum.slot)), requested_by: null, status: "completed", drafted: 1 },
      [], ["Mira Rowe"], [{ status: "pending", action_type: "inbox.reply.send" }], [],
    ]);
    now += 10 * 60_000; expect(await sched().run()).toMatchObject({ due: 0, finished: 0, drafted: 0 });
    now += HOUR; expect(await sched().run()).toMatchObject({ slot: "2026-10-20T13:00:00.000Z", due: 1, finished: 1, drafted: 0 });
    expect([await runsOf(h.a), model.prompts.length]).toMatchObject([[expect.anything(), { status: "completed", drafted: 0 }], 1]);
    await inq(h.a, "Ines Calder"); now += 25 * HOUR;
    await svc((tx) => setGlobalAgentSwitch(tx, { killed: true, note: "Checking", now: new Date(now) }));
    const b1 = (await runsOf(h.a)).length;
    expect([await sched().run(), (await runsOf(h.a)).length]).toMatchObject([{ globalKilled: true, due: 0, finished: 0, drafted: 0 }, b1]);
    await svc((tx) => setGlobalAgentSwitch(tx, { killed: false, now: new Date(now) }));
    expect(await sched().run()).toMatchObject({ globalKilled: false, due: 1, drafted: 1 });
    expect(model.prompts.map((p) => p.customerName)).toContain("Ines Calder");
    await inq(h.a, "Owen Pike"); now += 25 * HOUR; const b2 = (await runsOf(h.a)).length;
    await svc((tx) => tx.query("UPDATE agent_settings SET killed_at=$2,killed_by=$3,kill_note='Paused' WHERE tenant_id=$1",
      [h.a.tenantId, new Date(now), h.a.actorId]));
    expect(await sched().run()).toMatchObject({ due: 0, finished: 0 });
    const hr = new Date(now).getUTCHours(); await enable(h.a, { quiet: [hr * 60, hr * 60 + 60] });
    expect([await sched().run(), (await runsOf(h.a)).length, model.prompts.map((p) => p.customerName).includes("Owen Pike")])
      .toMatchObject([{ due: 0, finished: 0 }, b2, false]);
    await enable(h.a); expect(await sched().run()).toMatchObject({ due: 1, drafted: 1 });
    await inq(h.b, "Pia Lund"); now += 25 * HOUR; await enable(h.b, { maxDraftsPerDay: 1 });
    expect([await sched().run(), (await runsOf(h.b)).at(-1)]).toMatchObject([
      { due: 2, finished: 2, drafted: 1, stopped: 1, errors: 0 }, { status: "stopped", drafted: 1, stop_reason: "daily_cap" }]);
    now += HOUR; const order: string[] = [];
    const rec: Pick<FollowUpAgent, "runScheduled" | "stallRun" | "takeStep"> = { stallRun: (t, r) => agent.stallRun(t, r), takeStep: (s) => agent.takeStep(s),
      runScheduled: async (t, s) => { order.push(t); const r = await agent.runScheduled(t, s); now += 1_000; return r; } };
    const room = () => sched({ agent: rec, budgetMs: 1_500, perTenantMs: 1_000 }).run();
    expect([await room(), await room()])
      .toMatchObject([{ due: 2, finished: 1, budgetSpent: true }, { due: 1, finished: 1, budgetSpent: false }]);
    const [first, second] = order; expect(second).not.toBe(first);
    now += 1_000; await agent.runScheduled(first!, `manual-${randomUUID()}`); now += HOUR;
    expect([await room(), order[2], await room(), order[3]])
      .toMatchObject([{ due: 2, finished: 1, budgetSpent: true }, second, { due: 1, finished: 1 }, first]);
    now += HOUR;
    expect(await sched({ budgetMs: 1_000, perTenantMs: 1_001 }).run()).toMatchObject({ due: 2, finished: 0, budgetSpent: true });
    now += HOUR; const reports: ScheduledFollowUpReport[] = []; let failFirst = true;
    const flaky: Pick<FollowUpAgent, "runScheduled" | "stallRun" | "takeStep"> = { stallRun: (t, r) => agent.stallRun(t, r), takeStep: (s) => agent.takeStep(s),
      runScheduled: async (t, s) => { if (failFirst) { failFirst = false; throw new Error("connection reset"); }
        return agent.runScheduled(t, s); } };
    const fs = await sched({ agent: flaky, report: (e) => reports.push(e) }).run();
    expect([fs, reports, await sched().run()]).toMatchObject([{ due: 2, finished: 1, errors: 1 },
      [{ slot: fs.slot, error: new Error("connection reset") }], { due: 1, finished: 1, errors: 0 }]);
    now += HOUR; const [stuck, fresh] = [randomUUID(), randomUUID()];
    await svc((tx) => tx.query("INSERT INTO agent_runs (tenant_id,id,agent,started_at,max_decisions)"
      + " VALUES ($1,$2,'inquiry_followup',$3,3),($4,$5,'inquiry_followup',$6,3)",
    [h.a.tenantId, stuck, new Date(now - 16 * 60_000), h.b.tenantId, fresh, new Date(now - 60_000)]));
    // A run that a worker claimed after the sweep listed it is not counted.
    expect((await sched({ agent: { ...agent, stallRun: async () => null }, stallAfterMs: 15 * 60_000 }).run()).stalled).toBe(0);
    expect((await sched({ stallAfterMs: 15 * 60_000 }).run()).stalled).toBe(1);
    const cl = (await svc((tx) => tx.query<{ id: string; status: string; stop_reason: string | null }>(
      "SELECT id,status,stop_reason FROM agent_runs WHERE id=ANY($1::uuid[])", [[stuck, fresh]]))).rows;
    expect([cl.find((r) => r.id === stuck), cl.find((r) => r.id === fresh), (await sched({ stallAfterMs: 15 * 60_000 }).run()).stalled])
      .toMatchObject([{ status: "stopped", stop_reason: "stalled" }, { status: "running", stop_reason: null }, 0]);
  });
  it("works the run of a dead worker again before it starts new ones, inside the budget (G-29)", async () => {
    const { h } = api;
    now += 48 * HOUR; await inq(h.a, "Lena Voss"); await enable(h.a, { quiet: [0, 0] });
    await svc((tx) => tx.query("UPDATE agent_settings SET enabled=false WHERE tenant_id=$1", [h.b.tenantId]));
    now += 25 * HOUR; let dead = false;
    const db: typeof h.database.db = { ...h.database.db,
      tenant: (t, fn, o) => (dead ? Promise.reject(new Error("worker died")) : h.database.db.tenant(t, fn, o)) };
    const dying = createFollowUpAgent({ db, clock: clk, generateId: randomUUID }, { maxCandidatesPerRun: 3, // It dies with a model call out.
      model: { ...model, request: (p) => { dead = true; return model.request(p); } } });
    expect(await sched({ agent: dying }).run()).toMatchObject({ due: 1, finished: 0, errors: 1, resumed: 0 });
    now += 2 * 60_000;
    expect(await sched({ budgetMs: 1_000, perTenantMs: 1_001 }).run()).toMatchObject({ resumed: 0, finished: 0, budgetSpent: true });
    const globalSwitch = (killed: boolean) => svc((tx) => setGlobalAgentSwitch(tx, { killed, now: clk.now() }));
    await globalSwitch(true); expect(await sched().run()).toMatchObject({ resumed: 0, errors: 0, globalKilled: true }); await globalSwitch(false);
    // Also when the timer comes later than the stall time: an open run is worked first, and only what is left is closed.
    now += 30 * 60_000;
    expect(await sched().run()).toMatchObject({ resumed: 1, stalled: 0, due: 0, finished: 0, skipped: 1, errors: 0 });
    expect([(await runsOf(h.a)).at(-1), (await svc((tx) => tx.query("SELECT status,attempts FROM agent_tasks WHERE tenant_id=$1"
      + " ORDER BY created_at DESC LIMIT 1", [h.a.tenantId]))).rows]).toMatchObject([{ status: "completed", drafted: 0 }, [{ status: "done", attempts: 2 }]]);
    expect(await sched().run()).toMatchObject({ resumed: 0, due: 0, errors: 0 });
    now += HOUR; expect(await sched().run()).toMatchObject({ resumed: 0, due: 1, drafted: 1 }); // The next run asks the model again.
    // A step that fails is reported and counted, and the rest of the call goes on: here the slot's own run takes over.
    now += 24 * HOUR; await inq(h.a, "Omar Reyes"); now += 25 * HOUR; dead = false;
    expect(await sched({ agent: dying }).run()).toMatchObject({ due: 1, errors: 1 }); now += 2 * 60_000;
    const reports: ScheduledFollowUpReport[] = [], broken = { ...agent, takeStep: async () => { throw new Error("connection reset"); } };
    expect(await sched({ agent: broken, report: (e) => reports.push(e) }).run()).toMatchObject({ resumed: 0, errors: 1, due: 1, finished: 1 });
    expect(reports).toMatchObject([{ tenantId: h.a.tenantId, error: new Error("connection reset") }]);
  });
  it("wires templated reminders with signed link, heartbeats (PL-26), startup validation, anti-starvation, off switch", async () => {
    const [t0, BASE] = [Date.parse("2026-11-02T08:00:00.000Z"), "https://book.example.test"];
    const c2 = { now: () => new Date(t0) };
    const d2 = await createTestDatabase(); const fx2 = await createTwoTenantFixture(d2);
    try {
      const rt = new URL(d2.url); rt.username = "zs_runtime";
      const env = pe({ ...ON, FOLLOWUP_DATABASE_URL: rt.href, FOLLOWUP_SERVICE_DATABASE_URL: d2.url,
        AGENT_TEMPLATED: "on", PUBLIC_BOOKING_KEY_SECRET: KEY_SECRET, PUBLIC_BASE_URL: `${BASE}/` }).runner!;
      const s2 = <T>(w: (tx: Transaction) => Promise<T>) => asService(d2.servicePool, w);
      const deps = { db: d2.db, clock: c2, generateId: randomUUID };
      const [tid, rid, pid] = [fx2.a.tenantId, await addAllWeekResource(fx2, fx2.a.tenantId, null, 540, 1020, 525600), randomUUID()];
      await fx2.service((tx) => tx.query("INSERT INTO booking_pages (tenant_id,id,title,published,disclosure_version,created_at)"
        + " VALUES ($1,$2,'Book a fitting',true,'v1',$3)", [tid, pid, new Date(t0)]));
      const [own, stf] = [await addMemberRow(fx2, tid, "owner", new Date(t0)), await addMemberRow(fx2, tid, "staff", new Date(t0))];
      const stS = createSession(deps, { tenantId: tid, actorId: stf });
      const bid = (await stS.createBooking({ resourceId: rid, startsAt: "2026-11-02T10:00:00.000Z" }, randomUUID())).result.id;
      const cid = (await stS.upsertContact({ displayName: "Ana Ruiz", email: `ana-${randomUUID().slice(0, 8)}@haldenrowe.example` },
        randomUUID())).result.contact.id;
      await stS.linkBookingContact(bid, { contactId: cid, expectedRevision: 0 }, randomUUID());
      const tpl = createTemplateSession(deps, { tenantId: tid, actorId: own });
      await tpl.createRevision("appointment_reminder", { expectedRevision: (await tpl.getTemplate("appointment_reminder")).currentRevision,
        channel: "email", subject: "Note {business_name}", body: "Hi {customer_first_name} {booking_start_local}. "
        + "Change it: {booking_link}", timingHours: 24 }, randomUUID());
      const rev = (await tpl.getTemplate("appointment_reminder")).revisions[0]!;
      await tpl.approveTemplate("appointment_reminder", { revision: rev.revision, contentDigest: rev.contentDigest }, randomUUID());
      const owS = createSession(deps, { tenantId: tid, actorId: own });
      await owS.updateAgentKindSettings("appointment_reminder", { enabled: true, quietStartMinute: 0, quietEndMinute: 0, timeZone: "UTC",
        maxCostMicrosPerDay: 1_000_000, config: {}, expectedRevision: (await owS.getAgentKindStatus("appointment_reminder")).revision },
      randomUUID());
      const st = await startFollowUpRunner(env, { clock: c2, generateId: randomUUID });
      try { expect((await st.runner.run()).templated).toMatchObject({
        appointment_reminder: { due: 1, finished: 1, queued: 1, errors: 0 }, review_request: { due: 0, queued: 0 } }); }
      finally { await st.close(); }
      const link = `${BASE}/book/${signBookingKey(KEY_SECRET, { tenantId: tid, pageId: pid })}`;
      const sends = (await s2((tx) => tx.query<{ tenant_id: string; payload: { body: string } }>(
        "SELECT tenant_id,payload FROM outbox WHERE event_type='message.send_requested'"))).rows;
      const win = Math.max(env.slotMinutes * 120, Math.ceil(env.intervalMs / 1000) * 2);
      expect([sends.length, sends[0]!.tenant_id, sends[0]!.payload.body.includes(`Change it: ${link}`),
        (await s2((tx) => tx.query("SELECT tenant_id,agent,status FROM agent_runs"))).rows,
        (await s2((tx) => tx.query("SELECT runner,fresh_for_seconds FROM runner_heartbeats ORDER BY runner"))).rows]).toEqual([
        1, tid, true, [{ tenant_id: tid, agent: "appointment_reminder", status: "completed" }],
        [{ runner: "followup", fresh_for_seconds: win }, { runner: "templated", fresh_for_seconds: win }]]);
      const cnt = async () => Number((await s2((tx) => tx.query<{ n: string }>("SELECT count(*) AS n FROM agent_runs"))).rows[0]!.n);
      const before = await cnt();
      for (const templated of [{ ...env.templated!, bookingKeySecret: "" }, { ...env.templated!, publicBaseUrl: "" }])
        await expect(startFollowUpRunner({ ...env, templated }, { clock: c2, generateId: randomUUID }))
          .rejects.toThrow(/Invalid environment: (PUBLIC_BOOKING_KEY_SECRET|PUBLIC_BASE_URL)/);
      expect(await cnt()).toBe(before);
      await s2((tx) => tx.query("INSERT INTO agent_settings (tenant_id,agent_kind,enabled,quiet_start_minute,quiet_end_minute,config,"
        + "updated_at) VALUES ($1,'appointment_reminder',true,0,0,'{}'::jsonb,$2) ON CONFLICT (tenant_id,agent_kind)"
        + " DO UPDATE SET enabled=true,quiet_start_minute=0,quiet_end_minute=0,killed_at=NULL", [fx2.b.tenantId, new Date(t0)]));
      const ran: string[] = [];
      const rs = await createScheduledFollowUps({ service: s2,
        agent: { runScheduled: async () => { throw new Error("unused"); }, stallRun: async () => { throw new Error("unused"); },
          takeStep: async () => { throw new Error("unused"); } },
        templated: { runScheduled: async (k, t) => { ran.push(`${k}:${t}`);
          return { status: "completed", drafted: 0, skipped: 0, stopReason: null } as never; },
        stallRun: async () => { throw new Error("unused"); } },
        clock: c2, slotMinutes: 7, budgetMs: 5_000, stallAfterMs: 900_000, perTenantMs: 160_000 }).run();
      expect([ran.includes(`appointment_reminder:${fx2.b.tenantId}`), rs.budgetSpent]).toEqual([true, false]);
      await d2.pool.query("TRUNCATE runner_heartbeats");
      const off = await startFollowUpRunner({ ...env, templated: null }, { clock: c2, generateId: randomUUID });
      try { expect((await off.runner.run()).templated).toEqual({}); } finally { await off.close(); }
      expect((await s2((tx) => tx.query<{ runner: string }>("SELECT runner FROM runner_heartbeats"))).rows.map((r) => r.runner))
        .toEqual(["followup"]);
    } finally { await d2.close(); }
  }, 60_000);
});
