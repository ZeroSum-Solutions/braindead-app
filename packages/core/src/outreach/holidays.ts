// OS-11: US federal holidays (observed, 5 U.S.C. 6103(b)) plus day after Thanksgiving; excludes Inauguration Day.
import { civilFromDays, daysFromCivil, isoDate, isoWeekday } from "../booking/time-zone.js";

const nth = (y: number, m: number, wd: number, n: number) => {
  const first = daysFromCivil(y, m, 1);
  return first + ((wd - isoWeekday(first) + 7) % 7) + (n - 1) * 7;
};
const last = (y: number, m: number, wd: number) => {
  const end = daysFromCivil(y, m + 1, 1) - 1;
  return end - ((isoWeekday(end) - wd + 7) % 7);
};
const obs = (y: number, m: number, d: number) => {
  const days = daysFromCivil(y, m, d);
  const wd = isoWeekday(days);
  return wd === 6 ? days - 1 : wd === 7 ? days + 1 : days;
};
const cache = new Map<number, ReadonlySet<number>>();
function holidaysOf(year: number): ReadonlySet<number> {
  const hit = cache.get(year);
  if (hit) return hit;
  const tgx = nth(year, 11, 4, 4);
  const days = [obs(year, 1, 1), obs(year + 1, 1, 1), nth(year, 1, 1, 3), nth(year, 2, 1, 3), last(year, 5, 1),
    obs(year, 6, 19), obs(year, 7, 4), nth(year, 9, 1, 1), nth(year, 10, 1, 2), obs(year, 11, 11),
    tgx, tgx + 1, obs(year, 12, 25)];
  const set = new Set(days.filter((d) => civilFromDays(d).year === year));
  cache.set(year, set);
  return set;
}
export const isHolidayDays = (days: number): boolean => holidaysOf(civilFromDays(days).year).has(days);
export const holidayDates = (year: number): string[] => [...holidaysOf(year)].sort((a, b) => a - b).map(isoDate);
