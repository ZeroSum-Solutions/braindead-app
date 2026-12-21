// G-7: pure classification of Google events into UTC busy spans.
import { civilFromDays, DAY_MS, daysFromCivil, offsetAt } from "../booking/time-zone.js";
import type { GoogleEvent } from "./types.js";

export interface BusySpan { readonly start: number; readonly end: number }
export interface BusyOwner { readonly tenantId: string; readonly resourceId: string }

const FREE_TYPES = new Set(["workingLocation", "birthday"]);
const [MIN_INSTANT, MAX_INSTANT] = [-62135596800000, 253402300800000];
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|z|[+-](\d{2}):(\d{2}))$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function civilDays(value: string): number | null {
  const m = DATE.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const days = daysFromCivil(y, mo, d);
  const back = civilFromDays(days);
  return back.year === y && back.month === mo && back.day === d ? days : null;
}
function instantOf(value: string): number | null {
  const m = DATE_TIME.exec(value);
  if (!m) return null;
  const [mo, d, h, mi, s] = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return null;
  const inst = Date.parse(value);
  return Number.isFinite(inst) ? inst : null;
}
export function localMidnight(timeZone: string, days: number): number {
  const label = days * DAY_MS;
  const before = offsetAt(timeZone, label - DAY_MS);
  const after = offsetAt(timeZone, label + DAY_MS);
  for (const inst of [...new Set([label - before, label - after])].sort((x, y) => x - y))
    if (inst + offsetAt(timeZone, inst) === label) return inst;
  return label - before;
}
export function busySpan(ev: GoogleEvent, timeZone: string, own: BusyOwner): BusySpan | null {
  if (ev.status === "cancelled" || ev.transparency === "transparent") return null;
  if (ev.eventType !== undefined && FREE_TYPES.has(ev.eventType)) return null;
  if (ev.attendees?.some((a) => a?.self === true && a.responseStatus === "declined")) return null;
  const p = ev.extendedProperties?.private;
  if (p?.zs_booking !== undefined && p.zs_tenant === own.tenantId && p.zs_resource === own.resourceId) return null;
  const { start: s, end: e } = ev;
  if (!s || !e) return null;
  const [from, to] = typeof s.dateTime === "string" && typeof e.dateTime === "string"
    ? [instantOf(s.dateTime), instantOf(e.dateTime)]
    : s.dateTime === undefined && e.dateTime === undefined && typeof s.date === "string" && typeof e.date === "string"
      ? (() => {
        const [d0, d1] = [civilDays(s.date), civilDays(e.date)];
        return d0 !== null && d1 !== null ? [localMidnight(timeZone, d0), localMidnight(timeZone, d1)] : [null, null];
      })()
      : [null, null];
  return from !== null && to !== null && to > from && from >= MIN_INSTANT && to <= MAX_INSTANT ? { start: from, end: to } : null;
}
