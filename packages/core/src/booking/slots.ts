// F1 slot engine (B-5..B-16). All instants are UTC epoch milliseconds.
import {
  getAvailableSlotsInputSchema, ValidationFailed,
  type BookingResource, type GetAvailableSlots, type LocalAvailabilityWindow,
} from "@zs/contracts";
import { parseOrFail } from "../crm/rows.js";
import { DAY_MS, MINUTE_MS, isoDate, isoWeekday, offsetSegments } from "./time-zone.js";

export interface Span { readonly start: number; readonly end: number }
/** Sort a copy and join overlapping or touching spans (B-5, B-13 union semantics). */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const merged: { start: number; end: number }[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ start: s.start, end: s.end });
  }
  return merged;
}
/** Last span index with start <= value, or -1 (spans must be sorted and disjoint). */
function lastStartingAtOrBefore(spans: readonly Span[], value: number): number {
  let lo = 0, hi = spans.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.start <= value) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}
const overlapsAny = (spans: readonly Span[], start: number, end: number) => {
  const i = lastStartingAtOrBefore(spans, end - 1);
  return i >= 0 && spans[i]!.end > start;
};

export interface SlotRules {
  readonly timeZone: string;
  readonly weekly: ReadonlyMap<number, readonly Span[]>;
  readonly overrides: ReadonlyMap<string, readonly Span[]>;
  readonly slotLengthMinutes: number; readonly slotStepMinutes: number;
  readonly bufferBeforeMinutes: number; readonly bufferAfterMinutes: number;
  readonly minimumNoticeMinutes: number; readonly bookingHorizonMinutes: number;
}
const minuteSpans = (ws: readonly LocalAvailabilityWindow[]) =>
  mergeSpans(ws.map((w) => ({ start: w.startMinute, end: w.endMinute })));
export const compileRules = (r: BookingResource): SlotRules => ({
  timeZone: r.timeZone,
  weekly: new Map(r.weekly.map((w) => [w.weekday, minuteSpans(w.windows)])),
  overrides: new Map(r.overrides.map((o) => [o.date, minuteSpans(o.windows)])),
  slotLengthMinutes: r.slotLengthMinutes, slotStepMinutes: r.slotStepMinutes,
  bufferBeforeMinutes: r.bufferBeforeMinutes, bufferAfterMinutes: r.bufferAfterMinutes,
  minimumNoticeMinutes: r.minimumNoticeMinutes, bookingHorizonMinutes: r.bookingHorizonMinutes,
});

/** Bookable slot starts inside [from,to), sorted/unique; `busy` spans are pre-buffered. */
export function evaluateSlots(rules: SlotRules, from: number, to: number, busy: readonly Span[], now: number): number[] {
  const len = rules.slotLengthMinutes * MINUTE_MS, step = rules.slotStepMinutes;
  const earliest = Math.max(from, now + rules.minimumNoticeMinutes * MINUTE_MS); // B-11 inclusive
  const horizon = now + rules.bookingHorizonMinutes * MINUTE_MS; // B-12 exclusive
  if (earliest >= to || earliest >= horizon) return [];
  const available: Span[] = [], candidates = new Set<number>();
  for (const seg of offsetSegments(rules.timeZone, earliest, to)) {
    const firstDay = Math.floor((seg.start + seg.offset) / DAY_MS);
    const lastDay = Math.floor((seg.end - 1 + seg.offset) / DAY_MS);
    for (let day = firstDay; day <= lastDay; day++) {
      const midnight = day * DAY_MS - seg.offset;
      const ws = rules.overrides.get(isoDate(day)) ?? rules.weekly.get(isoWeekday(day)) ?? [];
      for (const w of ws) {
        const s = Math.max(midnight + w.start * MINUTE_MS, seg.start);
        const e = Math.min(midnight + w.end * MINUTE_MS, seg.end);
        if (s < e) available.push({ start: s, end: e });
        // B-8: grid on local minute-of-day, reset each local date.
        for (let m = Math.ceil(w.start / step) * step; m < w.end; m += step) {
          const t = midnight + m * MINUTE_MS;
          if (t >= seg.start && t < seg.end) candidates.add(t);
        }
      }
    }
  }
  const avail = mergeSpans(available), occ = mergeSpans(busy);
  const before = rules.bufferBeforeMinutes * MINUTE_MS, after = rules.bufferAfterMinutes * MINUTE_MS;
  return [...candidates].sort((a, b) => a - b).filter((s) => {
    const e = s + len;
    if (s < earliest || s >= horizon || e > to) return false; // B-10..B-12
    const c = avail[lastStartingAtOrBefore(avail, s)];
    return !!c && c.end >= e && !overlapsAny(occ, s - before, e + after); // B-9, B-14
  });
}

export function readClock(clock: { now(): Date }): number {
  const value: unknown = clock.now();
  const instant = value instanceof Date ? value.getTime() : Number.NaN;
  if (!Number.isFinite(instant)) throw new ValidationFailed("Clock returned an invalid instant");
  return instant;
}

export const getAvailableSlots: GetAvailableSlots = (input, deps) => {
  const { resource, range, busy: entries } = parseOrFail(getAvailableSlotsInputSchema, input);
  const busy = entries.map((e) => e.kind === "booking"
    ? { start: Date.parse(e.startsAt) - e.bufferBeforeMinutes * MINUTE_MS,
      end: Date.parse(e.endsAt) + e.bufferAfterMinutes * MINUTE_MS }
    : { start: Date.parse(e.startsAt), end: Date.parse(e.endsAt) });
  const rules = compileRules(resource), len = rules.slotLengthMinutes * MINUTE_MS;
  const starts = evaluateSlots(rules, Date.parse(range.startsAt), Date.parse(range.endsAt), busy, readClock(deps.clock));
  return {
    resourceId: resource.id, timeZone: resource.timeZone,
    slots: starts.map((s) => ({ startsAt: new Date(s).toISOString(), endsAt: new Date(s + len).toISOString() })),
  };
};
