import type { IndustryTemplatePreview, PipelineSummary, RECOMMENDABLE_CONNECTIONS } from "@zs/contracts";
import { minuteLabel } from "./agents";
import { plural } from "./plural";

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
type Weekly = IndustryTemplatePreview["resource"]["weekly"];

export function hoursLines(weekly: Weekly): string[] {
  const days = [...weekly].sort((a, b) => a.weekday - b.weekday).map((r) => ({
    weekday: r.weekday, hours: r.windows.map((w) => `${minuteLabel(w.startMinute)}–${minuteLabel(w.endMinute)}`).join(", "),
  }));
  const runs: { from: number; to: number; hours: string }[] = [];
  for (const day of days) {
    const last = runs.at(-1);
    if (last && last.to === day.weekday - 1 && last.hours === day.hours) last.to = day.weekday;
    else runs.push({ from: day.weekday, to: day.weekday, hours: day.hours });
  }
  return runs.map((r) => `${r.from === r.to ? DAY_NAMES[r.from - 1]! : `${DAY_NAMES[r.from - 1]!}–${DAY_NAMES[r.to - 1]!}`} ${r.hours}`);
}

export const initialZone = (profileZone: string | null | undefined, browser: string) => profileZone || browser;

export type DealTarget = { pipelineId: string; stageId: string };
export type DealTargetResult = DealTarget | { problem: "no_pipeline" | "no_open_stage" };

export function dealTarget(pipelines: readonly PipelineSummary[], setupPipelineId: string | null): DealTargetResult {
  const pipeline = setupPipelineId === null ? pipelines[0] : pipelines.find((item) => item.id === setupPipelineId);
  if (!pipeline) return { problem: "no_pipeline" };
  const stage = [...pipeline.stages].sort((a, b) => a.position - b.position).find((item) => item.outcome === "open");
  return stage ? { pipelineId: pipeline.id, stageId: stage.id } : { problem: "no_open_stage" };
}

export const messageTimingLine = (m: IndustryTemplatePreview["messages"][number]) =>
  `${plural(m.timingHours, "hour", "hours")} ${m.timing} the appointment, by ${m.channel === "sms" ? "text message" : "email"}`;

export type RecommendableConnection = (typeof RECOMMENDABLE_CONNECTIONS)[number];
export const CONNECTION_LABELS: Record<RecommendableConnection, string> = { shopify: "Shopify", google_calendar: "Google Calendar" };

export function durationLabel(minutes: number): string {
  if (minutes > 0 && minutes % 1440 === 0) return plural(minutes / 1440, "day", "days");
  if (minutes > 0 && minutes % 60 === 0) return plural(minutes / 60, "hour", "hours");
  return plural(minutes, "minute", "minutes");
}

export const calendarConnected = (connections: readonly { resourceId: string; status: string }[], resourceId: string) =>
  connections.some((item) => item.resourceId === resourceId && item.status === "active");
