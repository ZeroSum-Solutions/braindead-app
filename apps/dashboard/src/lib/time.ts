/** Small time-zone helpers built on Intl. All instants are ISO strings in UTC. */
export interface ZonedParts { year: number; month: number; day: number; weekday: number; minute: number }
export interface InstantRange { from: number; to: number }

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const parseKey = (dateKey: string) => dateKey.split("-").map(Number) as [number, number, number];

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      weekday: "short", hour: "numeric", minute: "numeric",
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}
export function zonedParts(instant: Date | string | number, zone: string): ZonedParts {
  const parts = partsFormatter(zone).formatToParts(new Date(instant));
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    weekday: WEEKDAYS[get("weekday")] ?? 1, minute: Number(get("hour")) * 60 + Number(get("minute")),
  };
}
function offsetMs(utcMs: number, zone: string): number {
  const p = zonedParts(utcMs, zone);
  return Date.UTC(p.year, p.month - 1, p.day, 0, p.minute) - Math.floor(utcMs / MINUTE_MS) * MINUTE_MS;
}
const wallMs = (utcMs: number, zone: string) => Math.floor(utcMs / MINUTE_MS) * MINUTE_MS + offsetMs(utcMs, zone);

/** Every instant reading this local wall time in `zone`, earliest first (0 in DST gap, 2 on fall-back). */
export function wallTimeInstants(year: number, month: number, day: number, minute: number, zone: string): number[] {
  const wall = Date.UTC(year, month - 1, day, 0, minute);
  const offsets = new Set([offsetMs(wall - 36 * HOUR_MS, zone), offsetMs(wall, zone), offsetMs(wall + 36 * HOUR_MS, zone)]);
  return [...offsets].map((offset) => wall - offset).filter((ms) => wallMs(ms, zone) === wall).sort((a, b) => a - b);
}
/** Local wall time to UTC; repeated times pick earlier, DST gaps pick first instant after gap. */
export function zonedTimeToUtc(year: number, month: number, day: number, minute: number, zone: string): Date {
  const exact = wallTimeInstants(year, month, day, minute, zone);
  if (exact.length > 0) return new Date(exact[0]!);
  const wall = Date.UTC(year, month - 1, day, 0, minute);
  const [before, after] = [offsetMs(wall - 36 * HOUR_MS, zone), offsetMs(wall + 36 * HOUR_MS, zone)];
  let [lo, hi] = [Math.floor((wall - Math.max(before, after)) / MINUTE_MS), Math.ceil((wall - Math.min(before, after)) / MINUTE_MS)];
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (wallMs(mid * MINUTE_MS, zone) >= wall) hi = mid;
    else lo = mid;
  }
  return new Date(hi * MINUTE_MS);
}
export const localIso = (ms: number, zone: string) => new Date(ms + offsetMs(ms, zone)).toISOString().slice(0, 19);
export const zonedDateKey = (instant: Date | string | number, zone: string) => {
  const p = zonedParts(instant, zone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
};
export const addDays = (dateKey: string, days: number) => {
  const [y, m, d] = parseKey(dateKey);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};
export const startOfZonedDay = (dateKey: string, zone: string) => zonedTimeToUtc(...parseKey(dateKey), 0, zone);
export const weekdayOf = (dateKey: string) => new Date(`${dateKey}T12:00:00Z`).getUTCDay() || 7;
export function formatTime(instant: string, zone: string): string {
  const date = new Date(instant);
  const p = zonedParts(date, zone);
  const repeated = wallTimeInstants(p.year, p.month, p.day, p.minute, zone).length > 1;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hour: "numeric", minute: "2-digit", ...(repeated ? { timeZoneName: "short" } : {}),
  }).format(date);
}
export const formatDay = (instant: string | Date, zone: string, style: "short" | "long" = "short") =>
  new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: style, month: style, day: "numeric" }).format(new Date(instant));
export const formatDateKey = (dateKey: string, style: "short" | "long" = "short") =>
  formatDay(`${dateKey}T12:00:00.000Z`, "UTC", style);
export const formatRange = (fromIso: string, toIso: string, zone: string) =>
  `${formatDay(fromIso, zone)}, ${formatTime(fromIso, zone)} until ${formatDay(toIso, zone)}, ${formatTime(toIso, zone)}`;
export function weekRanges(now: number, zone: string, weekStart: "monday" | "sunday"): { thisWeek: InstantRange; lastWeek: InstantRange } {
  const today = zonedDateKey(now, zone);
  const wd = weekdayOf(today);
  const start = addDays(today, -(weekStart === "monday" ? wd - 1 : wd % 7));
  const [thisFrom, thisTo, lastFrom] = [start, addDays(start, 7), addDays(start, -7)]
    .map((k) => startOfZonedDay(k, zone).getTime()) as [number, number, number];
  const lastTo = zonedTimeToUtc(...parseKey(addDays(today, -7)), zonedParts(now, zone).minute, zone).getTime()
    + (((now % MINUTE_MS) + MINUTE_MS) % MINUTE_MS);
  return { thisWeek: { from: thisFrom, to: thisTo }, lastWeek: { from: lastFrom, to: Math.max(lastFrom, lastTo) } };
}
