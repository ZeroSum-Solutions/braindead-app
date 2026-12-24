// A returned cron summary counts as failed when work items failed and none succeeded.
type Counts = Readonly<Record<string, unknown>>;
const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const sum = (src: Counts, keys: readonly string[]) => keys.reduce((t, k) => t + n(src[k]), 0);
const rec = (v: unknown): Counts => (typeof v === "object" && v !== null ? (v as Counts) : {});
const check = (failed: number, succeeded: number, what: string, unit = "errors") =>
  failed > 0 && succeeded === 0 ? `every ${what} of the run failed (${failed} ${unit})` : null;
const outcomes = (src: Counts) => ({
  failed: n(src.error),
  succeeded: Object.entries(src).reduce((t, [k, v]) => (k !== "error" && k !== "skipped" ? t + n(v) : t), 0),
});

const RULES: Readonly<Record<string, (r: Counts) => string | null>> = {
  delivery: (r) => check(n(r.errors), sum(r, ["sent", "retried", "blocked", "dead"]), "delivery"),
  activepieces: (r) => check(n(r.errors), sum(r, ["delivered", "retried", "dead"]), "webhook delivery"),
  billing: (r) => {
    const [s, sh] = [outcomes(rec(r.outcomes)), outcomes(rec(rec(r.shopify).outcomes))];
    return check(s.failed + sh.failed, s.succeeded + sh.succeeded, "billing item");
  },
  followup: (r) => {
    const ts = Object.values(rec(r.templated)).map(rec);
    return check(n(r.errors) + ts.reduce((t, k) => t + n(k.errors), 0),
      sum(r, ["drafted", "skipped", "stopped", "resumed"]) + ts.reduce((t, k) => t + sum(k, ["queued", "skipped", "stopped"]), 0),
      "follow-up tenant run");
  },
  calendar: (r) => check(
    sum(rec(r.counts), ["stepsFailed", "syncFailed", "pushesFailed", "channelFailures"]),
    sum(rec(r.counts), ["notifications", "disconnected", "synced", "pushed", "channelsOpened", "channelsStopped", "reauthorized"]),
    "calendar step", "failures",
  ),
  outreach: (r) => check(n(rec(r.counts).stepsFailed), n(rec(r.counts).stepsSucceeded), "outreach mailbox step", "failures"),
  connections: (r) => check(n(r.failed), n(r.succeeded), "connections work item", "failures"),
  "approval-alerts": (r) => check(sum(r, ["errors", "refused", "unknown"]), sum(r, ["sent", "gone"]), "alert", "failures"),
};

export const runFailure = (job: string, result: object): string | null => RULES[job]?.(result as Counts) ?? null;
export class CronRunFailed extends Error {
  constructor(job: string, reason: string) { super(`${job} run finished with only failures: ${reason}`); this.name = "CronRunFailed"; }
}
