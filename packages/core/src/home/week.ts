// Week ranges for Home (inbox-home.md H-3). Pure; caller passes instant from injected clock.
import type { WeekStart } from "@zs/contracts";
import { DAY_MS, isoWeekday, offsetAt, offsetSegments } from "../booking/time-zone.js";

export interface Range { readonly from: number; readonly to: number }

/** First instant in `zone` whose wall clock reads `label` or later (handles DST gap/overlap). */
export function firstInstantAtOrAfter(zone: string, label: number): number {
  for (const seg of offsetSegments(zone, label - 2 * DAY_MS, label + 2 * DAY_MS))
    if (seg.end + seg.offset > label) return Math.max(seg.start, label - seg.offset);
  throw new RangeError(`No instant near label ${label} in ${zone}`);
}

export function weekRanges(now: number, zone: string, weekStart: WeekStart): { thisWeek: Range; lastWeek: Range } {
  const label = now + offsetAt(zone, now);
  const day = Math.floor(label / DAY_MS);
  const weekday = isoWeekday(day);
  const weekLabel = (day - (weekStart === "monday" ? weekday - 1 : weekday % 7)) * DAY_MS;
  return {
    thisWeek: { from: firstInstantAtOrAfter(zone, weekLabel), to: firstInstantAtOrAfter(zone, weekLabel + 7 * DAY_MS) },
    lastWeek: { from: firstInstantAtOrAfter(zone, weekLabel - 7 * DAY_MS), to: firstInstantAtOrAfter(zone, label - 7 * DAY_MS) },
  };
}
