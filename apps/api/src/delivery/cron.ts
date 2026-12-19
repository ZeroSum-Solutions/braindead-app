// Shared GET /cron/<job> route (resend.md R-9, stripe.md S-8, activepieces.md W-14, agents.md G-13).
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { apiErrorBody, PLAN_PRICE_ALERT_JOB } from "@zs/core";
import { startCronRun, type CronAlerts } from "../cron-alerts.js";
import { CronRunFailed, runFailure } from "../cron-outcome.js";
import { responseHeaders } from "../response-headers.js";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function cronRoutes(config: {
  readonly cronSecret: string | null;
  readonly runner: { run(): Promise<object> } | null;
  readonly onError?: (error: unknown) => void;
  readonly path?: string;
  readonly killSwitch?: string;
  readonly name?: string;
  readonly alerts?: CronAlerts;
}) {
  const path = config.path ?? "/cron/delivery";
  const job = path.replace(/^\/cron\//, "");
  const killSwitch = config.killSwitch ?? "DELIVERY_WORKER";
  const name = config.name ?? "Delivery";
  const app = new Hono().use("*", responseHeaders);
  app.get(path, async (c) => {
    if (config.cronSecret === null) return c.json(apiErrorBody("NotFound", "Route not found"), 404);
    c.header("Cache-Control", "no-store");
    // Constant-time digest comparison so credential length never leaks.
    if (!timingSafeEqual(digest(c.req.header("authorization") ?? ""), digest(`Bearer ${config.cronSecret}`)))
      return c.json(apiErrorBody("Unauthorized", "Invalid cron credentials"), 401);
    if (!config.runner) return c.json({ ran: false, reason: `${killSwitch} is off` }, 200);
    const run = startCronRun({ now: () => new Date() });
    let result: object;
    try {
      result = await config.runner.run();
    } catch (error) {
      config.onError?.(error);
      await config.alerts?.failed(job, error, run);
      return c.json(apiErrorBody("Unavailable", `${name} run failed`), 503);
    }
    if (job === "billing") await config.alerts?.notifyOpen(PLAN_PRICE_ALERT_JOB, run);
    const failure = runFailure(job, result);
    if (failure === null) await config.alerts?.succeeded(job, run);
    else await config.alerts?.failed(job, new CronRunFailed(job, failure), run);
    return c.json({ ran: true, ...result }, 200);
  });
  return app.notFound((c) => c.json(apiErrorBody("NotFound", "Route not found"), 404));
}
