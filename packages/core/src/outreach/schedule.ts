// OS-11, OS-12: pure local date, business day, holiday, send window and warm-up functions.
import { civilFromDays, DAY_MS, daysFromCivil, isoDate, isoWeekday, MINUTE_MS, offsetAt } from "../booking/time-zone.js";
import { isHolidayDays } from "./holidays.js";

export interface LocalMoment { readonly date: string; readonly days: number; readonly minutes: number; }
export interface WarmupRamp { readonly start: number; readonly step: number; readonly periodDays: number; }
export const DEFAULT_WARMUP: WarmupRamp = Object.freeze({ start: 5, step: 5, periodDays: 7 });

export function localMoment(timeZone: string, instantMs: number): LocalMoment {
  const label = instantMs + offsetAt(timeZone, instantMs);
  const days = Math.floor(label / DAY_MS);
  return { date: isoDate(days), days, minutes: Math.floor((label - days * DAY_MS) / MINUTE_MS) };
}
export function dateToDays(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new RangeError(`Expected YYYY-MM-DD, got ${date}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = daysFromCivil(y, mo, d);
  const back = civilFromDays(days);
  if (back.year !== y || back.month !== mo || back.day !== d) throw new RangeError(`Not a calendar date: ${date}`);
  return days;
}
export const isBusinessDay = (date: string): boolean => isoWeekday(dateToDays(date)) <= 5;
export const isHoliday = (date: string): boolean => isHolidayDays(dateToDays(date));
export const isSendDay = (date: string): boolean => isBusinessDay(date) && !isHoliday(date);
export const isDue = (nextDueOn: string, today: string): boolean => nextDueOn <= today;
export const inWindow = (minutes: number, startMin: number, endMin: number): boolean => minutes >= startMin && minutes < endMin;

export function nextSendDay(date: string): string {
  let days = dateToDays(date);
  while (isoWeekday(days) > 5 || isHolidayDays(days)) days += 1;
  return isoDate(days);
}
export function addBusinessDays(date: string, count: number): string {
  if (!Number.isInteger(count) || count < 0) throw new RangeError("Expected a whole number of business days of at least 0");
  let days = dateToDays(date);
  for (let left = count; left > 0; left -= 1) do days += 1; while (isoWeekday(days) > 5);
  return isoDate(days);
}
export function clockMinutes(clock: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if (!m) throw new RangeError(`Expected HH:MM, got ${clock}`);
  return Number(m[1]) * 60 + Number(m[2]);
}
export function mayStartSend(input: {
  readonly timeZone: string; readonly nowMs: number; readonly windowStartMin: number; readonly windowEndMin: number;
}): boolean {
  const local = localMoment(input.timeZone, input.nowMs);
  return isSendDay(local.date) && inWindow(local.minutes, input.windowStartMin, input.windowEndMin);
}
export function nextLocalMidnight(timeZone: string, instantMs: number): number {
  const label = (localMoment(timeZone, instantMs).days + 1) * DAY_MS;
  return label - offsetAt(timeZone, label - offsetAt(timeZone, label));
}
export function warmupCap(firstSendDate: string, today: string, cap: number, ramp: WarmupRamp = DEFAULT_WARMUP): number {
  if (!Number.isInteger(cap) || cap < 1) throw new RangeError("The cap must be a whole number of at least 1");
  if (!Number.isInteger(ramp.start) || ramp.start < 1 || !Number.isInteger(ramp.step) || ramp.step < 0
    || !Number.isInteger(ramp.periodDays) || ramp.periodDays < 1) throw new RangeError("Invalid warm-up ramp");
  const days = dateToDays(today) - dateToDays(firstSendDate);
  if (days < 0) throw new RangeError("Today is before the first send date");
  return Math.min(cap, ramp.start + ramp.step * Math.floor(days / ramp.periodDays));
}
