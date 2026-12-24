// Cron alert rows against Postgres (database clock), redaction, recorder safety, and cron route wiring.
import { describe, expect, it, vi } from "vitest";
import { createCronAlerts, describeCronError, listOpenCronAlerts, startCronRun } from "../src/cron-alerts.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { followUpCronRoutes } from "../src/followup/cron.js";
import { activepiecesCronRoutes } from "../src/activepieces/cron.js";
import { CRON_AUTH, CRON_SECRET, sleep, useCronDb } from "./helpers-t09.js";
const db = useCronDb();
const [clock, realClock] = [{ now: () => new Date("2026-11-08T10:00:00.000Z") }, { now: () => new Date() }];
const mk = (extra: Partial<Parameters<typeof createCronAlerts>[0]> = {}) =>
  createCronAlerts({ service: db.service, clock, report: () => undefined, ...extra });
const open = () => listOpenCronAlerts(db.service);
type ReqApp = { request: (p: string, init?: RequestInit) => Response | Promise<Response> };
const hit = (app: ReqApp, path: string, init: RequestInit = CRON_AUTH) => app.request(path, init);
const deliv = (runner: Parameters<typeof cronRoutes>[0]["runner"], alerts = mk(), cronSecret: string | null = CRON_SECRET) =>
  cronRoutes({ cronSecret, runner, alerts, onError: () => undefined });
describe("cron alert rows, safety, redaction and routes", () => {
  it("tracks open/dedup/concurrent/skew/close/reopen/runtime-role-denied/constraints", async () => {
    const [t0, a] = [Date.now(), mk()];
    await a.succeeded("delivery");
    expect(await db.rows()).toEqual([]);
    await a.failed("billing", new Error("Stripe read timed out"));
    const [first] = await db.rows();
    expect(first).toMatchObject({ job: "billing", failure_count: 1, last_error: "Error: Stripe read timed out",
      resolved_at: null, notified_at: null });
    // The row reads the database clock twice, so the two times can fall in different milliseconds.
    expect([Math.abs(first.opened_at.getTime() - t0) < 10_000, Math.abs(first.last_failed_at.getTime() - first.opened_at.getTime()) < 1_000]).toEqual([true, true]);
    await sleep(15); await a.failed("billing", new Error("second")); await a.failed("billing", new Error("third"));
    const [deduped] = await db.rows();
    expect([deduped.failure_count, deduped.last_error, deduped.opened_at.getTime(), deduped.last_failed_at.getTime() > first.opened_at])
      .toEqual([3, "Error: third", first.opened_at.getTime(), true]);
    await Promise.all(Array.from({ length: 12 }, (_, i) => a.failed("billing", new Error(`overlap ${i}`))));
    expect((await db.rows())[0].failure_count).toBe(15);
    await a.failed("connections", new Error("y"));
    expect((await listOpenCronAlerts(db.service)).map((x) => x.job).sort()).toEqual(["billing", "connections"]);
    await db.state.database.pool.query("UPDATE cron_alerts SET last_failed_at=now()+interval '1 hour', last_error='Error: newest'"
      + " WHERE job='billing'");
    const skewed = (await db.rows()).find((r) => r.job === "billing")!;
    await a.failed("billing", new Error("older write"));
    const after = (await db.rows()).find((r) => r.job === "billing")!;
    expect([after.failure_count, after.last_failed_at.getTime(), after.last_error]).toEqual([16, skewed.last_failed_at.getTime(),
      "Error: newest"]);
    await db.clear();
    const slow = startCronRun(realClock);
    await sleep(15); await a.failed("billing", new Error("down")); await a.succeeded("billing", slow);
    expect((await listOpenCronAlerts(db.service)).length).toBe(1);
    await sleep(15); await a.succeeded("billing", startCronRun(realClock));
    const [closed] = await db.rows();
    expect([await listOpenCronAlerts(db.service), closed.resolved_at !== null]).toEqual([[], true]);
    await sleep(10); await a.failed("billing", new Error("down again"));
    const [reopened] = await db.rows();
    expect(reopened).toMatchObject({ failure_count: 1, last_error: "Error: down again", resolved_at: null, notified_at: null });
    expect(reopened.opened_at.getTime()).toBeGreaterThanOrEqual(closed.resolved_at.getTime());
    await expect(db.state.database.db.withoutTenant((tx) => tx.query("SELECT * FROM cron_alerts"))).rejects.toThrow(/permission denied/);
    await expect(db.state.database.db.withoutTenant((tx) => tx.query(
      "INSERT INTO cron_alerts (job, opened_at, last_failed_at, last_error) VALUES ('x', now(), now(), 'x')")))
      .rejects.toThrow(/permission denied/);
    const c = await db.state.database.pool.query(
      "SELECT conname FROM pg_constraint WHERE conrelid='public.cron_alerts'::regclass AND contype='c'");
    expect(c.rows.map((r: { conname: string }) => r.conname).sort())
      .toEqual(["cron_alerts_count", "cron_alerts_error_length", "cron_alerts_job"]);
  });
  it("never throws on DB/value/hook errors, caps hung DB, skips late work, and retries notify", async () => {
    const [r1, r2, r3] = [vi.fn(), vi.fn(), vi.fn()];
    const broken = mk({ service: () => Promise.reject(new Error("db down")), report: r1 });
    await expect(broken.failed("billing", new Error("x"))).resolves.toBeUndefined();
    await expect(broken.succeeded("billing")).resolves.toBeUndefined();
    expect(r1).toHaveBeenCalledTimes(2);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const thrown = [Object.assign(Object.create(null), { message: "no toString" }),
      { toString() { throw new Error("bug"); } }, circular, undefined, null, Symbol("s"), 42, "text", { message: "obj" }];
    for (const v of thrown) await expect(mk({ report: r2 }).failed("billing", v)).resolves.toBeUndefined();
    expect([(await db.rows())[0].failure_count, r2.mock.calls.length]).toEqual([thrown.length, 0]);
    for (const v of thrown.slice(0, 5)) expect(typeof describeCronError(v)).toBe("string");
    await expect(mk({ service: () => Promise.reject(new Error("down")), report: () => { throw new Error("log bug"); } })
      .failed("billing", new Error("x"))).resolves.toBeUndefined();
    const hung = mk({ service: () => new Promise(() => undefined), report: r3, capMs: 300 });
    const t0 = Date.now();
    await hung.failed("billing", new Error("x")); await hung.succeeded("billing");
    expect([Date.now() - t0 < 1_000, r3.mock.calls.length]).toEqual([true, 2]);
    const hold = vi.fn();
    const empty = mk({ service: hold as never, monotonicMs: () => 60_000 });
    await empty.failed("billing", new Error("x"), { startedAt: new Date(), startedMonotonicMs: 0 });
    await empty.succeeded("billing", { startedAt: new Date(), startedMonotonicMs: 0 });
    expect(hold).not.toHaveBeenCalled();
    await db.clear();
    let accepted = false;
    const notify = vi.fn(async (_m: unknown, o?: { timeoutMs?: number }) => {
      expect((o?.timeoutMs ?? 0) > 0 && (o?.timeoutMs ?? 9999) <= 3_000).toBe(true);
      return accepted;
    });
    const na = mk({ notify });
    await na.failed("billing", new Error("1")); await na.failed("billing", new Error("2"));
    expect([notify.mock.calls.length, (await db.rows())[0].notified_at]).toEqual([2, null]);
    accepted = true;
    await na.failed("billing", new Error("3")); await na.failed("billing", new Error("4"));
    expect([notify.mock.calls.length, (await db.rows())[0].notified_at !== null]).toEqual([3, true]);
    await sleep(10); await na.succeeded("billing", startCronRun(realClock)); await sleep(10); await na.failed("billing", new Error("back"));
    const k2 = (notify.mock.calls[2]![0] as { openedAt: string }).openedAt;
    expect([notify.mock.calls.length, (notify.mock.calls[0]![0] as { openedAt: string }).openedAt === k2,
      (notify.mock.calls[3]![0] as { openedAt: string }).openedAt !== k2]).toEqual([4, true, true]);
  });
  const LEAKS = ["hunter2", "AbCdEf1234567890", "0123456789abcdef", "ABCDEFGH12345678", "eyJhbGci", "abc.def-123",
    "s3cr3tvalue", "ABCD1234", "jane.doe", "example.co.uk"];
  it.each<[string, string, string]>([
    ["URL", "connect failed postgres://user:hunter2@db.example.com:5432/app", "<url>"],
    ["Resend key", "key re_AbCdEf1234567890xyz was refused", "<secret>"],
    ["Shopify admin", `bad ${"shp" + "at"}_0123456789abcdef0123456789abcdef`, "<secret>"],
    ["Shopify custom", `bad ${"shp" + "ca"}_0123456789abcdef0123456789abcdef`, "<secret>"],
    ["Shopify secret", `bad ${"shp" + "ss"}_0123456789abcdef0123456789abcdef`, "<secret>"],
    ["Stripe secret", "sk_live_ABCDEFGH12345678", "<secret>"], ["Stripe restricted", "rk_live_ABCDEFGH12345678", "<secret>"],
    ["Stripe webhook", "whsec_ABCDEFGH12345678", "<secret>"],
    ["JWT", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJl rejected", "<jwt>"],
    ["bearer", "Authorization: Bearer abc.def-123", "Bearer <secret>"],
    ["password pair", "login failed password=hunter2 for user", "password=<secret>"],
    ["token pair", "call failed token: s3cr3tvalue", "token=<secret>"],
    ["api_key pair", "bad api_key=ABCD1234", "api_key=<secret>"],
    ["secret pair", "client_secret=ABCD1234 invalid", "client_secret=<secret>"],
    ["key pair", "invalid key=ABCD1234", "key=<secret>"], ["email", "no mailbox for jane.doe+test@example.co.uk", "<email>"],
  ])("redacts %s", (_l, msg, marker) => {
    const text = describeCronError(new Error(msg));
    expect(text).toContain(marker);
    for (const l of LEAKS) expect(text).not.toContain(l);
  });
  it("keeps plain error text, truncates at 500, and wires all cron routes + PL-2 + headers", async () => {
    expect([describeCronError(new TypeError("pool exhausted after 3 tries")),
      describeCronError(new Error("x".repeat(2000))).length, describeCronError("")])
      .toEqual(["TypeError: pool exhausted after 3 tries", 500, "unknown error"]);
    let fail = true;
    const bApp = cronRoutes({ path: "/cron/billing", name: "Billing", cronSecret: CRON_SECRET, alerts: mk(), onError: () => undefined,
      runner: { run: async () => { if (fail) throw new Error("pool exhausted"); return { done: 1 }; } } });
    expect([(await hit(bApp, "/cron/billing")).status, (await hit(bApp, "/cron/billing")).status]).toEqual([503, 503]);
    expect(await open()).toMatchObject([{ job: "billing", failureCount: 2, lastError: "Error: pool exhausted" }]);
    fail = false; await sleep(15);
    expect([(await hit(bApp, "/cron/billing")).status, await open()]).toEqual([200, []]);
    let sum: object = { passes: 1, ingested: 0, claimed: 3, sent: 0, retried: 0, blocked: 0, dead: 0, errors: 3, budgetSpent: false };
    const del = deliv({ run: async () => sum });
    expect([(await hit(del, "/cron/delivery")).status, (await open())[0]!.lastError])
      .toEqual([200, expect.stringContaining("every delivery of the run failed (3 errors)")]);
    sum = { passes: 1, ingested: 0, claimed: 3, sent: 2, retried: 0, blocked: 0, dead: 0, errors: 1, budgetSpent: false };
    await sleep(15);
    expect([(await hit(del, "/cron/delivery")).status, await open()]).toEqual([200, []]);
    await db.clear();
    const [t0, bad] = [Date.now(), { run: async () => { throw new Error("boom"); } }];
    expect([
      (await hit(deliv(bad, mk({ service: () => Promise.reject(new Error("db down")) })), "/cron/delivery")).status,
      (await hit(deliv(bad, mk({ service: () => new Promise(() => undefined), capMs: 300 })), "/cron/delivery")).status,
      Date.now() - t0 < 1_500,
    ]).toEqual([503, 503, true]);
    const boom = { run: async () => { throw new Error("must not run"); } };
    expect([
      (await hit(deliv(boom), "/cron/delivery", { headers: { Authorization: "Bearer wrong" } })).status,
      (await hit(deliv(boom, mk(), null), "/cron/delivery", {})).status,
      (await hit(deliv(null), "/cron/delivery")).status, (await db.rows()).length,
    ]).toEqual([401, 404, 200, 0]);
    const fu = (runner: unknown) => followUpCronRoutes({ cronSecret: CRON_SECRET, runner: runner as never, alerts: mk(),
      onError: () => undefined });
    const ap = (runner: unknown) => activepiecesCronRoutes({ cronSecret: CRON_SECRET, runner: runner as never, alerts: mk(),
      onError: () => undefined });
    expect([(await hit(fu(bad), "/cron/followup")).status, (await hit(ap(bad), "/cron/activepieces")).status]).toEqual([503, 503]);
    expect((await open()).map((x) => x.job).sort()).toEqual(["activepieces", "followup"]);
    await sleep(15);
    await hit(fu({ run: async () => ({ done: 1 }) }), "/cron/followup");
    expect((await open()).map((x) => x.job)).toEqual(["activepieces"]);
    await db.clear();
    await hit(fu({ run: async () => ({ errors: 2, drafted: 0, skipped: 0, stopped: 0 }) }), "/cron/followup");
    await hit(ap({ run: async () => ({ errors: 2, delivered: 0, retried: 0, dead: 0 }) }), "/cron/activepieces");
    expect((await open()).map((x) => x.job).sort()).toEqual(["activepieces", "followup"]);
    await db.clear();
    await db.state.database.pool.query(
      "INSERT INTO cron_alerts (job,opened_at,last_failed_at,failure_count,last_error)"
      + " VALUES ('billing-plan-price',now(),now(),1,'Stripe subscription sub_x (tenant t) has an unknown price lookup key')");
    let accept = false; const notify = vi.fn(async () => accept);
    const routes = cronRoutes({ cronSecret: CRON_SECRET, path: "/cron/billing", killSwitch: "BILLING_WORKER", name: "Billing",
      runner: { run: async () => ({ passes: 1, claimed: 0, outcomes: {}, budgetSpent: false }) }, alerts: mk({ notify }) });
    await hit(routes, "/cron/billing"); accept = true; await hit(routes, "/cron/billing"); await hit(routes, "/cron/billing");
    expect([notify.mock.calls.length, (await db.rows()).map((r) => [r.job, r.notified_at !== null])])
      .toEqual([2, [["billing-plan-price", true]]]);
    const [okR, nfR] = [await hit(deliv({ run: async () => ({}) }), "/cron/delivery"),
      await hit(deliv({ run: async () => ({}) }), "/cron/other", {})];
    expect([okR.headers.get("X-Content-Type-Options"), okR.headers.get("Cache-Control"), nfR.status,
      nfR.headers.get("X-Content-Type-Options")]).toEqual(["nosniff", "no-store", 404, "nosniff"]);
  });
});
