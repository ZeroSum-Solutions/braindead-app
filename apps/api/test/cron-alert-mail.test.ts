// Operator alert email: new/reopen sends once, repeat silent, unset skips, send errors never reach the cron.
import { describe, expect, it, vi } from "vitest";
import { createOpsAlertMailer } from "../src/cron-alert-mail.js";
import { createCronAlerts, listOpenCronAlerts, startCronRun } from "../src/cron-alerts.js";
import { cronRoutes } from "../src/delivery/cron.js";
import { callAt, CRON_AUTH, CRON_SECRET, MAIL_ENV, mailBody, sleep, useCronDb } from "./helpers-t09.js";
const db = useCronDb();
const [clock, realClock] = [{ now: () => new Date("2026-11-08T10:00:00.000Z") }, { now: () => new Date() }];
const mailer = (env: Record<string, string | undefined>, fetch?: unknown, report: (...a: unknown[]) => void = () => undefined) =>
  createOpsAlertMailer({ env, ...(fetch ? { fetch: fetch as never } : {}), report });
const wired = (env: Record<string, string | undefined>, reply = async () => new Response('{"id":"em_1"}', { status: 200 })) => {
  const [sent, log] = [vi.fn(reply), vi.fn()];
  return { sent, log, a: createCronAlerts({ service: db.service, clock, report: () => undefined, notify: mailer(env, sent, log) }) };
};
describe("operator alert email", () => {
  it("sends once on first failure, ignores repeats, re-sends on reopen/per-job, skips invalid config", async () => {
    const { sent, a } = wired(MAIL_ENV);
    await a.failed("billing", new Error("pool exhausted"));
    const [url, init] = callAt(sent);
    const hdr = init.headers as Record<string, string>;
    expect([sent.mock.calls.length, url, hdr.Authorization])
      .toEqual([1, "https://api.resend.com/emails", `Bearer ${MAIL_ENV.RESEND_API_KEY}`]);
    expect(hdr["Idempotency-Key"]).toMatch(/^cron-alert:billing:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+[+-]\d{2}$/);
    expect(mailBody(sent)).toMatchObject({ from: MAIL_ENV.RESEND_FROM, to: ["ops@example.com"],
      subject: '[ZS Hub unknown environment] Cron job "billing" is failing', text: expect.stringContaining("Error: pool exhausted") });
    await sleep(10); await a.failed("billing", new Error("x")); await sleep(10); await a.failed("billing", new Error("x"));
    expect(sent).toHaveBeenCalledTimes(1);
    await sleep(10); await a.succeeded("billing", startCronRun(realClock)); await sleep(10); await a.failed("billing", new Error("again"));
    expect([sent.mock.calls.length, mailBody(sent, 1).text.includes("Error: again")]).toEqual([2, true]);
    await a.failed("delivery", new Error("y"));
    expect(sent).toHaveBeenCalledTimes(3);
    await db.clear();
    const unset = wired({ ...MAIL_ENV, OPS_ALERT_EMAIL: undefined });
    await unset.a.failed("billing", new Error("x")); await unset.a.failed("delivery", new Error("y"));
    expect([unset.sent.mock.calls.length, unset.log.mock.calls.length, (await listOpenCronAlerts(db.service)).length]).toEqual([0, 1, 2]);
    expect(String(unset.log.mock.calls[0]![0])).toContain("OPS_ALERT_EMAIL is not set");
    const bad = wired({ ...MAIL_ENV, OPS_ALERT_EMAIL: "a@example.com, b@example.com" });
    await bad.a.failed("calendar", new Error("x"));
    const noR = wired({ OPS_ALERT_EMAIL: "ops@example.com" });
    await noR.a.failed("connections", new Error("x"));
    expect([bad.sent.mock.calls.length, bad.log.mock.calls.length, noR.sent.mock.calls.length]).toEqual([0, 1, 0]);
    expect(String(noR.log.mock.calls[0]![0])).toContain("Resend settings are unusable");
  });
  it("swallows send/notifier errors, skips mail on DB error, reports env, returns bool, and aborts", async () => {
    const thrown = wired(MAIL_ENV, async () => { throw new Error("network down"); });
    await expect(thrown.a.failed("billing", new Error("x"))).resolves.toBeUndefined();
    const refused = wired(MAIL_ENV, async () => new Response("{}", { status: 403 }));
    await expect(refused.a.failed("delivery", new Error("x"))).resolves.toBeUndefined();
    expect([String(thrown.log.mock.calls[0]![0]), String(refused.log.mock.calls[0]![0])])
      .toEqual([expect.stringContaining("not sent"), expect.stringContaining("HTTP 403")]);
    const report = vi.fn();
    await expect(createCronAlerts({ service: db.service, clock, report, notify: () => Promise.reject(new Error("bug")) })
      .failed("calendar", new Error("x"))).resolves.toBeUndefined();
    expect([report.mock.calls.length, (await listOpenCronAlerts(db.service)).map((x) => x.job).sort()])
      .toEqual([1, ["billing", "calendar", "delivery"]]);
    const reply = await cronRoutes({ path: "/cron/billing", cronSecret: CRON_SECRET, alerts: thrown.a, onError: () => undefined,
      runner: { run: async () => { throw new Error("boom"); } } }).request("/cron/billing", CRON_AUTH);
    expect([reply.status, (await reply.json()).error.code]).toEqual([503, "Unavailable"]);
    const never = vi.fn(async () => new Response("{}", { status: 200 }));
    await createCronAlerts({ service: () => Promise.reject(new Error("db down")), clock, report: () => undefined,
      notify: mailer(MAIL_ENV, never) }).failed("billing", new Error("x"));
    expect(never).not.toHaveBeenCalled();
    const msg = { job: "billing", openedAt: "2026-11-08 10:00:00.123456+00", failureCount: 1, error: "Error: x" };
    const [pvSent, plSent, log] = [vi.fn(async () => new Response("{}")), vi.fn(async () => new Response("{}")), vi.fn()];
    const prevEnv = { ...MAIL_ENV, VERCEL_ENV: "preview", VERCEL_PROJECT_PRODUCTION_URL: "zs-business-workers.vercel.app" };
    await expect(mailer(prevEnv, pvSent)(msg)).resolves.toBe(true);
    const pv = mailBody(pvSent);
    expect([pv.subject, pv.text.includes("Environment: preview. Project: zs-business-workers.vercel.app."),
      pv.text.includes("run in the preview database"), pv.text.includes("production")])
      .toEqual(['[ZS Hub preview] Cron job "billing" is failing', true, true, false]);
    await mailer(MAIL_ENV, plSent)(msg);
    expect(mailBody(plSent).text).toContain("Environment: unknown environment. Project: unknown project.");
    expect([
      await mailer({ ...MAIL_ENV, OPS_ALERT_EMAIL: undefined }, undefined, log)(msg),
      await mailer(MAIL_ENV, async () => new Response("{}", { status: 500 }), log)(msg),
      await mailer(MAIL_ENV, async () => { throw new Error("down"); }, log)(msg),
      await mailer(MAIL_ENV, async () => new Response("{}", { status: 202 }), log)(msg),
    ]).toEqual([false, false, false, true]);
    let signal: AbortSignal | undefined;
    await mailer(MAIL_ENV, async (_u: string, init: RequestInit) => { signal = init.signal as AbortSignal; return new Response("{}"); })(
      msg, { timeoutMs: 50 });
    await sleep(80);
    expect(signal?.aborted).toBe(true);
  });
});
