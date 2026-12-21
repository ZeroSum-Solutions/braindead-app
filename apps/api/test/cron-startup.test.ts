// Cron startup failures raise CronStartupFailed alert, mail once, answer 503; auth runs before build.
import { afterEach, describe, expect, it, vi } from "vitest";
import { asService, createRuntimePool } from "@zs/db";
import { activepiecesCronRoutes } from "../src/activepieces/cron.js";
import { PLACEHOLDER_CRON_SECRET } from "../src/cron-common.js";
import { createCronAlerts, describeCronError, startCronRun } from "../src/cron-alerts.js";
import { createStartupAlerts, guardCronEntry, type CronEntry, type CronHandler, type StartupAlerts } from "../src/cron-startup.js";
import { parseDeliveryEnv } from "../src/delivery/config.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { followUpCronRoutes } from "../src/followup/cron.js";
import { callAt, CRON_SECRET, MAIL_ENV, mailBody, okMail, RESEND_KEY, sleep, useCronDb } from "./helpers-t09.js";

vi.mock("@zs/db", async (orig) => {
  const actual = await orig<typeof import("@zs/db")>();
  return { ...actual, createRuntimePool: vi.fn(actual.createRuntimePool) };
});
type Settings = Record<string, string | undefined>;
const db = useCronDb(() => vi.mocked(createRuntimePool).mockClear());
const clock = { now: () => new Date("2026-11-08T10:30:00.000Z") };
const req = (hdr: Record<string, string> = { Authorization: `Bearer ${CRON_SECRET}` }, path = "/cron/delivery", method = "GET") =>
  new Request(`https://workers.example${path}`, { method, headers: hdr });
const served: CronHandler = () => new Response("ok", { status: 200 });
const idle: StartupAlerts = { record: async () => undefined, closeStartup: async () => undefined };
const pool = () => db.state.database.pool;
const baseEnv = (): Settings => ({ ...MAIL_ENV, CRON_SECRET, DELIVERY_DATABASE_URL: db.state.serviceUrl });
const broken = (): Settings => ({ ...baseEnv(), DELIVERY_WORKER: "on" });
const reset = async () => { await db.clear(); vi.mocked(createRuntimePool).mockClear(); };
const callsOf = (...fns: Array<{ mock: { calls: unknown[] } }>) => fns.map((f) => f.mock.calls.length);
const poolCalls = () => vi.mocked(createRuntimePool).mock.calls.length;
const mkCr = () => createCronAlerts({ service: (w) => asService(pool(), w), clock: { now: () => new Date() }, report: () => undefined });
let created: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(created.map((a) => a.dispose())); created = []; });
const guard = (env: Settings, build: () => CronEntry | Promise<CronEntry>, sa = idle, extra: object = {},
  job = "delivery", cronPath = "/cron/delivery") =>
  guardCronEntry({ job, cronPath, env, clock, report: () => undefined, startupAlerts: sa, build, ...extra });
const mkAlerts = (env: Settings, send = okMail()) => {
  const logs: string[] = [];
  const alerts = createStartupAlerts({ env, clock, databaseUrlVariable: "DELIVERY_DATABASE_URL",
    fetch: send as never, report: (l) => logs.push(l) });
  created.push(alerts); return { alerts, logs, send };
};
const deliveryEntry = (env: Settings, send = okMail()) => {
  const { alerts, logs } = mkAlerts(env, send);
  const build = vi.fn((): CronEntry => ({ fetch: cronRoutes({ cronSecret: parseDeliveryEnv(env).cronSecret, runner: null }).fetch }));
  return { handler: guard(env, build, alerts, { report: (l: string) => logs.push(l) }), send, logs, build };
};
describe("startup alerts, auth ordering and recovery", () => {
  it("records/mails once, reuses pool, logs missing email once, and coalesces concurrent calls", async () => {
    const { handler, send } = deliveryEntry(broken());
    const res = await handler(req()); const [row] = await db.rows();
    expect([res.status, res.headers.get("cache-control"), row.job, row.failure_count, row.resolved_at, row.notified_at !== null])
      .toEqual([503, "no-store", "delivery", 1, null, true]);
    expect(row.last_error).toMatch(/^CronStartupFailed: delivery failed to start: Invalid environment: .*DELIVERY_PRICE_EMAIL/);
    expect(mailBody(send).subject).toContain('Cron job "delivery" is failing');
    await handler(req()); await handler(req());
    expect([(await db.rows())[0].failure_count, send.mock.calls.length, poolCalls()]).toEqual([3, 1, 1]);
    await reset();
    const nm = deliveryEntry({ ...broken(), OPS_ALERT_EMAIL: undefined });
    await nm.handler(req()); await nm.handler(req()); await nm.handler(req());
    expect([nm.logs.filter((l) => l.includes("OPS_ALERT_EMAIL is not set")).length, (await db.rows())[0].failure_count,
      (await db.rows())[0].notified_at]).toEqual([1, 3, null]);
    await reset();
    const build = vi.fn(async (): Promise<CronEntry> => { await sleep(30); throw new Error("Invalid environment: X is missing"); });
    const h = guard(broken(), build, mkAlerts(broken()).alerts);
    expect((await Promise.all([h(req()), h(req()), h(req())])).map((a) => a.status)).toEqual([503, 503, 503]);
    expect([build.mock.calls.length, (await db.rows())[0].failure_count, poolCalls()]).toEqual([1, 1, 1]);
  });
  it.each<[string, () => Settings, Record<string, string>, number]>([
    ["placeholder", () => ({ ...broken(), CRON_SECRET: PLACEHOLDER_CRON_SECRET }),
      { Authorization: `Bearer ${PLACEHOLDER_CRON_SECRET}` }, 401],
    ["short secret", () => ({ ...broken(), CRON_SECRET: "short" }), { Authorization: "Bearer short" }, 401],
    ["wrong bearer", broken, { Authorization: "Bearer wrong" }, 401],
    ["no header", broken, {}, 401], ["unset secret", () => ({ ...broken(), CRON_SECRET: undefined }), {}, 404],
  ])("auth %s runs before build with no side effects", async (_n, env, hdr, status) => {
    const { handler, send, logs, build } = deliveryEntry(env());
    expect([(await handler(req(hdr))).status, ...callsOf(build, vi.mocked(createRuntimePool), send), logs, await db.rows()])
      .toEqual([status, 0, 0, 0, [], []]);
  });
  it("handles bad path/method/URL, otherPaths=build backoff, handler throws, and good starts", async () => {
    const d = deliveryEntry(broken());
    expect([(await d.handler(req({ Authorization: `Bearer ${CRON_SECRET}` }, "/internal/connections/run", "POST"))).status,
      (await d.handler(req({ Authorization: `Bearer ${CRON_SECRET}` }, "/cron/delivery", "POST"))).status,
      (await guard(broken(), () => ({ fetch: served }))(
        { method: "GET", url: "not a url", headers: new Headers() } as unknown as Request)).status,
      d.build.mock.calls.length, d.logs]).toEqual([404, 404, 404, 0, []]);
    const other = mkAlerts(broken()); const b2 = vi.fn((): CronEntry => { throw new Error("pool refused"); });
    const h2 = guard(broken(), b2, other.alerts, { otherPaths: "build", report: (l: string) => other.logs.push(l) });
    expect([(await h2(req({}, "/webhooks/shopify", "POST"))).status, (await h2(req({}, "/webhooks/shopify", "POST"))).status,
      b2.mock.calls.length, other.logs, await db.rows()]).toEqual([503, 503, 1, [], []]);
    expect([(await h2(req())).status, b2.mock.calls.length, (await db.rows()).length]).toEqual([503, 2, 1]);
    await reset();
    const [rec, boom] = [vi.fn(async () => undefined), new Error("route bug")];
    const th = guard(broken(), () => ({ fetch: () => { throw boom; } }), { ...idle, record: rec });
    await expect(th(req())).rejects.toBe(boom); await expect(th(req())).rejects.toBe(boom);
    expect([rec.mock.calls.length, await db.rows()]).toEqual([0, []]);
    const good = mkAlerts(baseEnv());
    const runner = { run: vi.fn(async () => ({ sent: 2, retried: 0, blocked: 0, dead: 0, errors: 0 })) };
    const res = await guard(baseEnv(), () => ({ fetch: cronRoutes({ cronSecret: CRON_SECRET, runner, alerts: mkCr() }).fetch }),
      good.alerts)(req());
    expect([res.status, await res.json(), ...callsOf(runner.run, good.send, vi.mocked(createRuntimePool)), await db.rows()])
      .toEqual([200, expect.objectContaining({ ran: true, sent: 2 }), 1, 0, 0, []]);
  });
  it.each<[string, string, (a: ReturnType<typeof createCronAlerts>) => CronEntry]>([
    ["billing", "/cron/billing", (a) => ({ fetch: cronRoutes({ path: "/cron/billing", killSwitch: "BILLING_WORKER",
      name: "Billing", cronSecret: CRON_SECRET, runner: { run: async () => ({ outcomes: { paid: 1 } }) }, alerts: a }).fetch })],
    ["calendar", "/cron/calendar", (a) => ({ fetch: cronRoutes({ path: "/cron/calendar", killSwitch: "CALENDAR_WORKER",
      name: "Calendar", cronSecret: CRON_SECRET, runner: { run: async () => ({ counts: { synced: 1 } }) }, alerts: a }).fetch })],
    ["delivery", "/cron/delivery", (a) => ({ fetch: cronRoutes({ cronSecret: CRON_SECRET, runner: { run: async () => ({ sent: 1 }) },
      alerts: a }).fetch })],
    ["followup", "/cron/followup", (a) => ({ fetch: followUpCronRoutes({ cronSecret: CRON_SECRET,
      runner: { run: async () => ({ drafted: 1 }) } as never, alerts: a }).fetch })],
    ["activepieces", "/cron/activepieces", (a) => ({ fetch: activepiecesCronRoutes({ cronSecret: CRON_SECRET,
      runner: { run: async () => ({ delivered: 1 }) } as never, alerts: a }).fetch })],
  ])("%s closes startup alert on next good run", async (job, path, entryFor) => {
    let n = 0; const alerts = mkCr();
    const h = guard(baseEnv(), () => { if (++n === 1) throw new Error("Invalid environment: X is missing"); return entryFor(alerts); },
      mkAlerts(baseEnv()).alerts, {}, job, path);
    expect([(await h(req(undefined, path))).status, (await db.rows())[0]]).toMatchObject([503,
      { job, resolved_at: null, last_error: expect.stringContaining("CronStartupFailed") }]);
    await sleep(20);
    expect([(await h(req(undefined, path))).status, (await db.rows())[0].resolved_at !== null]).toEqual([200, true]);
  });
  it("closes stale startup alert once when disabled (not run failure) and ignores unauthorized", async () => {
    const { alerts } = mkAlerts(baseEnv());
    await pool().query("INSERT INTO cron_alerts (job,opened_at,last_failed_at,failure_count,last_error) VALUES"
      + " ('delivery',now(),now(),2,'CronStartupFailed: delivery failed to start: Invalid environment: X'),"
      + " ('billing',now(),now(),1,'Error: Stripe read timed out')");
    const [spy, h] = [vi.spyOn(alerts, "closeStartup"), guard(baseEnv(), () => ({ fetch: served, disabled: true }), alerts)];
    expect([(await h(req({ Authorization: "Bearer wrong" }))).status, (await db.rows()).find((r) => r.job === "delivery")!.resolved_at])
      .toEqual([401, null]);
    expect([(await h(req())).status, (await h(req())).status, spy.mock.calls.length]).toEqual([200, 200, 1]);
    const byJob = Object.fromEntries((await db.rows()).map((r) => [r.job, r]));
    expect([byJob.delivery.resolved_at !== null, byJob.billing.resolved_at]).toEqual([true, null]);
  });
  it("serializes retry, times out/adopts hung build, skips late mail, handles fallback & redaction", async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const recGate = vi.fn(async () => { await gate; }); let builds = 0;
    const hs = guard(broken(), () => (++builds === 1 ? (() => { throw new Error("transient"); })() : { fetch: served }),
      { ...idle, record: recGate });
    const p1 = hs(req()); await sleep(30); const p2 = hs(req()); await sleep(30);
    expect([recGate.mock.calls.length, builds]).toEqual([1, 1]); release();
    expect([(await Promise.all([p1, p2])).map((r) => r.status), builds]).toEqual([[503, 200], 2]);
    let finish!: (e: CronEntry) => void;
    const [bHung, rHung] = [vi.fn(() => new Promise<CronEntry>((r) => { finish = r; })), vi.fn(async () => undefined)];
    const hh = guard(broken(), bHung, { ...idle, record: rHung }, { buildTimeoutMs: 40 }); const t0 = Date.now();
    expect([(await hh(req())).status, Date.now() - t0 < 2_000, (await hh(req())).status, bHung.mock.calls.length])
      .toEqual([503, true, 503, 1]);
    expect(String((rHung.mock.calls[0] as unknown as [{ error: Error }])[0].error.message)).toContain("build timed out");
    finish({ fetch: served }); await sleep(10);
    expect([(await hh(req())).status, bHung.mock.calls.length]).toEqual([200, 1]);
    const late = mkAlerts({ ...MAIL_ENV, CRON_SECRET }); const t1 = Date.now();
    await late.alerts.record({ job: "delivery", error: new Error("late") as never,
      run: { startedAt: new Date(), startedMonotonicMs: performance.now() - 29_000 } });
    expect([Date.now() - t1 < 500, late.send.mock.calls.length, late.logs.some((l) => l.includes("no time left for the email"))])
      .toEqual([true, 0, true]);
    const ref = deliveryEntry(broken(), vi.fn(async () => new Response("no", { status: 500 })));
    expect([(await ref.handler(req())).status, ref.send.mock.calls.length, (await db.rows())[0].notified_at]).toEqual([503, 1, null]);
    await reset();
    const down = deliveryEntry({ ...broken(), DELIVERY_DATABASE_URL: "postgres://zs_service@127.0.0.1:1/postgres",
      VERCEL_ENV: "preview", VERCEL_PROJECT_PRODUCTION_URL: "hub-preview.example.app" });
    expect([(await down.handler(req())).status, poolCalls(), down.send.mock.calls.length]).toEqual([503, 1, 1]);
    expect(callAt(down.send)[1].headers).toMatchObject({
      "Idempotency-Key": "cron-alert:unrecorded:preview:hub-preview.example.app:delivery:2026-11-08T10:00:00.000Z" });
    const m = mailBody(down.send);
    expect([m.subject.includes("failed to start (not recorded)"), m.text.includes("could not be written to cron_alerts"),
      m.text.includes("at most once an hour"), m.text.includes("closes by itself"), m.text.includes("SELECT job")])
      .toEqual([true, true, true, false, false]);
    await reset();
    const noUrl = deliveryEntry({ ...broken(), DELIVERY_DATABASE_URL: undefined });
    expect([(await noUrl.handler(req())).status, poolCalls(), noUrl.send.mock.calls.length, await db.rows(),
      noUrl.logs.some((l) => l.includes("has no usable DELIVERY_DATABASE_URL"))]).toEqual([503, 0, 1, [], true]);
    const logs: string[] = [];
    const masked = guard({ CRON_SECRET, DELIVERY_WORKER: "maybe" },
      () => { parseDeliveryEnv({ CRON_SECRET, DELIVERY_WORKER: "maybe" }); return { fetch: served }; },
      { ...idle, record: async () => { throw new Error("recorder exploded"); } }, { report: (l: string) => logs.push(l) });
    const mr = await masked(req());
    expect([mr.status, (await mr.json()).error, logs.some((l) => l.includes("DELIVERY_WORKER must be on or off")),
      logs.some((l) => l.includes("recorder exploded"))])
      .toEqual([503, expect.objectContaining({ code: "Unavailable", message: "delivery failed to start" }), true, true]);
  });
  it.each<[string, Settings]>([
    ["hosted without CA", { DELIVERY_DATABASE_URL: "postgres://svc:pw@db.example.co:5432/postgres" }],
    ["invalid CA", { DATABASE_CA_CERT: "not a certificate" }], ["empty CA", { DATABASE_CA_CERT: "" }],
    ["URL query options", { DELIVERY_DATABASE_URL: "postgres://zs_service@127.0.0.1:55432/postgres?sslmode=disable" }],
  ])("opens no pool for %s", async (_n, patch) => {
    const { handler, send } = deliveryEntry({ ...broken(), ...patch });
    expect([(await handler(req())).status, poolCalls(), send.mock.calls.length, await db.rows()]).toEqual([503, 0, 1, []]);
  });
  it("redacts secrets everywhere, preserves validation messages, and starts run clock", async () => {
    const leak = ["connect failed postgres://svc:hunter2pw@db.example.co:5432/postgres?x=1", "password=hunter2pw", RESEND_KEY,
      "Bearer abc.def-ghi", "ops@example.com", "re_abc-1234567890zz", "sb_secret_abcdefgh1234", "csk-abcdefgh1234"].join(" ");
    const { alerts, logs, send } = mkAlerts(baseEnv());
    await guard(baseEnv(), () => { throw new Error(leak); }, alerts, { report: (l: string) => logs.push(l) })(req());
    const texts = [(await db.rows())[0]!.last_error as string, mailBody(send).text as string, mailBody(send).subject as string, ...logs];
    expect([logs.length > 0, texts[0]!.includes("CronStartupFailed")]).toEqual([true, true]);
    for (const t of texts)
      expect(t).not.toMatch(/hunter2pw|k{24}|abc\.def|svc:|db\.example\.co|ops@example\.com|abc-1234567890|abcdefgh1234/);
    expect([
      describeCronError(new Error("GOOGLE_TOKEN_PRIVATE_KEY: must be base64; X_SECRET: Invalid input: expected string")),
      describeCronError(new Error("api_key: hunter2 and TOKEN=abc123")),
      describeCronError(new Error("re_abc-1234567890zz sb_secret_abcdefgh1234 csk-abcdefgh1234 sk-ant-abcdefghij")),
      performance.now() - startCronRun({ now: () => new Date() }).startedMonotonicMs < 1_000,
    ]).toEqual([
      "Error: GOOGLE_TOKEN_PRIVATE_KEY: must be base64; X_SECRET: Invalid input: expected string",
      "Error: api_key=<secret> and TOKEN=<secret>", "Error: <secret> <secret> <secret> <secret>", true,
    ]);
  });
});
