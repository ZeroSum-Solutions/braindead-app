// Time-zone arithmetic for F1 slots (UTC epoch ms; label = wall clock read as UTC ms).
export const MINUTE_MS = 60_000, DAY_MS = 86_400_000;
const SAMPLE_MS = 3_600_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (timeZone: string) => {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", era: "short", year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
};

/** Days since 1970-01-01 for a proleptic Gregorian civil date. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year, era = Math.floor(y / 400), yoe = y - era * 400;
  const doy = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468;
}
export function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468, era = Math.floor(z / 146097), doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153), month = mp < 10 ? mp + 3 : mp - 9;
  return { year: era * 400 + yoe + (month <= 2 ? 1 : 0), month, day: doy - Math.floor((153 * mp + 2) / 5) + 1 };
}
/** ISO weekday: 1 = Monday .. 7 = Sunday (1970-01-01 was Thursday). */
export const isoWeekday = (days: number): number => ((((days + 3) % 7) + 7) % 7) + 1;
const pad = (v: number, n: number) => String(v).padStart(n, "0");
export const isoDate = (days: number): string => {
  const { year, month, day } = civilFromDays(days);
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
};
/** Zone offset (label minus instant) in whole seconds. */
export function offsetAt(timeZone: string, instant: number): number {
  const second = Math.floor(instant / 1000) * 1000;
  const p = Object.fromEntries(formatter(timeZone).formatToParts(second).map((x) => [x.type, x.value]));
  const year = p.era === "BC" || p.era === "B" ? 1 - Number(p.year) : Number(p.year);
  return daysFromCivil(year, Number(p.month), Number(p.day)) * DAY_MS +
    ((Number(p.hour) * 60 + Number(p.minute)) * 60 + Number(p.second)) * 1000 - second;
}
export interface OffsetSegment { readonly start: number; readonly end: number; readonly offset: number }
/** Split [from,to) into maximal constant-offset pieces (assumes <= 1 transition/hour). */
export function offsetSegments(timeZone: string, from: number, to: number): OffsetSegment[] {
  const segs: OffsetSegment[] = [];
  let start = from, probe = from, offset = offsetAt(timeZone, from);
  while (probe < to) {
    const next = Math.min(probe + SAMPLE_MS, to), sample = next === to ? to - 1 : next;
    if (offsetAt(timeZone, sample) !== offset) {
      let lo = Math.floor(probe / 1000), hi = Math.floor(sample / 1000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetAt(timeZone, mid * 1000) === offset) lo = mid; else hi = mid;
      }
      const change = Math.min(Math.max(hi * 1000, from), to);
      if (change > start) segs.push({ start, end: change, offset });
      start = probe = change; offset = offsetAt(timeZone, change);
    } else probe = next;
  }
  if (to > start) segs.push({ start, end: to, offset });
  return segs;
}
