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
  const label = now + offsetAt(zone, now), day = Math.floor(label / DAY_MS), wd = isoWeekday(day);
  const start = (day - (weekStart === "monday" ? wd - 1 : wd % 7)) * DAY_MS;
  return {
    thisWeek: { from: firstInstantAtOrAfter(zone, start), to: firstInstantAtOrAfter(zone, start + 7 * DAY_MS) },
    lastWeek: { from: firstInstantAtOrAfter(zone, start - 7 * DAY_MS), to: firstInstantAtOrAfter(zone, label - 7 * DAY_MS) },
  };
}
/** The local day `now` is in (H-9): 23, 24 or 25 hours long. */
export function dayRange(now: number, zone: string): Range {
  const start = Math.floor((now + offsetAt(zone, now)) / DAY_MS) * DAY_MS;
  return { from: firstInstantAtOrAfter(zone, start), to: firstInstantAtOrAfter(zone, start + DAY_MS) };
}
