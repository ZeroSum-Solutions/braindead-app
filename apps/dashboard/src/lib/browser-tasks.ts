import type { BrowserAction, BrowserRun, BrowserStatus, BrowserStopReason } from "@zs/contracts";

export const BROWSER_STOP_WORDS: Record<BrowserStopReason, string> = {
  origin_denied: "it tried to leave the sites you allowed",
  write_refused: "the page asked it to change something, and website tasks only read",
  needs_vision: "the page needs to be seen, which website tasks cannot do yet",
  needs_owner: "it needs an owner to look at the site",
  killed: "an owner or team member stopped website tasks",
  disabled: "website tasks or this site are switched off",
  step_cap: "it reached its step limit",
  deadline: "it ran out of time",
  cost_cap: "it reached its cost limit",
  stalled: "it stopped answering",
  insufficient_funds: "the balance is too low to pay for the run",
  model_error: "the helper that plans the steps failed",
  runner_error: "the computer that runs the task failed",
  company_budget: "your agents and website tasks together reached the company's daily limit",
};
export const BROWSER_RUN_STATUS: Record<BrowserRun["status"], { label: string; tone: "accent" | "success" | "warn" | "neutral" }> = {
  queued: { label: "Waiting", tone: "neutral" }, running: { label: "Running", tone: "accent" },
  completed: { label: "Done", tone: "success" }, stopped: { label: "Stopped", tone: "warn" },
};
export const BROWSER_ACTION_WORDS: Record<BrowserAction, string> = {
  sign_in: "Signed in", open: "Opened a page", click_link: "Followed a link",
  set_date_filter: "Chose the month", download: "Saved an invoice", stop: "Finished",
};
export const BROWSER_BLOCKED_WORDS: Record<NonNullable<BrowserStatus["blockedBy"]>, string> = {
  global_killed: "Website tasks are stopped for every business right now.",
  disabled: "Website tasks are off. An owner can turn them on in the settings.",
  tenant_killed: "Website tasks are stopped. An owner can resume them.",
  daily_cap: "Today's limit of runs is used up. It starts again tomorrow.",
  cost_cap: "Today's cost limit is used up. It starts again tomorrow.",
  company_budget: "Your agents and website tasks together leave too little of the company's daily limit for a website task. It can run again as that cost drops. If it still can't after a day, your plan's limit is too small for it.",
};
export const BROWSER_REFUSED_WORDS: Record<string, string> = {
  ...BROWSER_BLOCKED_WORDS,
  target_disabled: "This website is switched off. An owner can turn it on first.",
};
export const stopSentence = (run: Pick<BrowserRun, "status" | "stopReason">) =>
  run.status === "stopped" && run.stopReason ? `Stopped because ${BROWSER_STOP_WORDS[run.stopReason]}.` : null;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];
export const monthLabel = (month: string) => {
  const [year, number] = month.split("-");
  return `${MONTH_NAMES[Number(number) - 1] ?? month} ${year}`;
};
export function recentMonths(now: Date, count = 12): string[] {
  let [year, month] = [now.getUTCFullYear(), now.getUTCMonth() + 1];
  return Array.from({ length: count }, () => {
    const label = `${year}-${String(month).padStart(2, "0")}`;
    if (--month === 0) { month = 12; year -= 1; }
    return label;
  });
}
export const fileSize = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
