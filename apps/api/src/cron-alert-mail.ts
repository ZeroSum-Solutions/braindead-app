// Plain operator email via Resend for new/reopened cron alerts (never throws; missing config logs once).
import { parseResendEnv } from "@zs/core";

export interface CronAlertMessage {
  readonly job: string; readonly openedAt: string; readonly failureCount: number; readonly error: string; readonly unrecorded?: boolean;
}
export type CronAlertNotifier = (message: CronAlertMessage, options?: { readonly timeoutMs?: number }) => Promise<boolean>;

const ADDRESS = /^[^\s,;<>@]+@[^\s,;<>@]+\.[^\s,;<>@]+$/;
const cleanOrigin = (v: string | undefined) => (v ?? "").replace(/[^A-Za-z0-9.:_-]/g, "").slice(0, 80);

export function createOpsAlertMailer(deps: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly report?: (message: string, detail?: unknown) => void;
}): CronAlertNotifier {
  const report = deps.report ?? ((msg, detail) => console.warn(msg, detail ?? ""));
  const doFetch = deps.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  let setup: { to: string; apiKey: string; from: string; endpoint: string } | "off" | null = null;
  const off = (msg: string, detail?: unknown): "off" => { report(msg, detail); return (setup = "off"); };

  function configured() {
    if (setup !== null) return setup;
    const to = deps.env.OPS_ALERT_EMAIL?.trim();
    if (!to) return off("OPS_ALERT_EMAIL is not set: cron failure alerts are recorded but not emailed");
    if (!ADDRESS.test(to)) return off("OPS_ALERT_EMAIL is not a single email address: cron failure alerts are not emailed");
    try {
      const r = parseResendEnv(deps.env);
      return (setup = { to, apiKey: r.apiKey, from: r.from, endpoint: `${(r.baseUrl ?? "https://api.resend.com").replace(/\/+$/, "")}/emails` });
    } catch (e) { return off("Cron failure alerts are not emailed: the Resend settings are unusable", e instanceof Error ? e.message : e); }
  }

  return async (msg, options) => {
    try {
      const mail = configured();
      if (mail === "off") return false;
      const env = cleanOrigin(deps.env.VERCEL_ENV) || "unknown environment";
      const proj = cleanOrigin(deps.env.VERCEL_PROJECT_PRODUCTION_URL) || cleanOrigin(deps.env.VERCEL_URL) || "unknown project";
      const unrec = msg.unrecorded === true;
      const text = [
        unrec ? `The scheduled job "${msg.job}" failed to start (seen in the hour of ${msg.openedAt}).`
          : `The scheduled job "${msg.job}" failed at ${msg.openedAt}.`,
        `Environment: ${env}. Project: ${proj}.`, "", `Error: ${msg.error}`, "",
        ...(unrec ? [
          "This failure could not be written to cron_alerts (the database URL is missing or unusable, or the database did not answer), "
          + "so no alert row exists and nothing closes it.",
          "While the job keeps failing to start you get this email at most once an hour. Check the function log in Vercel for the job.",
        ] : [
          "You get this email when an alert opens (again later only if the send did not go through), "
          + "and again only if it is fixed and then fails again.",
          `To see every open alert, run in the ${env} database:`,
          "  SELECT job, failure_count, last_failed_at, last_error FROM cron_alerts WHERE resolved_at IS NULL;",
          "The alert closes by itself on the next good run.",
        ]),
      ].join("\n");
      const res = await doFetch(mail.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mail.apiKey}`, "Content-Type": "application/json", "User-Agent": "zs-business-cron-alerts",
          "Idempotency-Key": `${unrec ? `cron-alert:unrecorded:${env}:${proj}` : "cron-alert"}:${msg.job}:${msg.openedAt}`,
        },
        body: JSON.stringify({
          from: mail.from, to: [mail.to], text,
          subject: `[ZS Hub ${env}] Cron job "${msg.job}" ${unrec ? "failed to start (not recorded)" : "is failing"}`,
        }),
        redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.floor(Math.min(4_000, options?.timeoutMs ?? 4_000)))),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status < 200 || res.status >= 300) { report(`Cron alert email for ${msg.job} refused: HTTP ${res.status}`); return false; }
      return true;
    } catch (e) { report(`Cron alert email for ${msg.job} not sent`, e instanceof Error ? e.message : e); return false; }
  };
}
