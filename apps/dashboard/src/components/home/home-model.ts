import { useSyncExternalStore } from "react";
import type { BookingListQuery, BookingView, ListResult } from "@/lib/api";
import { addDays, formatDateKey, formatDay, formatTime, startOfZonedDay, zonedDateKey } from "@/lib/time";
import { currencyDigits, formatMoney, formatNumber } from "@/lib/utils";

export type QueryStatus = "pending" | "error" | "success";
export type NeedsState = "checking" | "unknown" | "settled";

export const needsState = (statuses: QueryStatus[]): NeedsState =>
  statuses.includes("error") ? "unknown" : statuses.includes("pending") ? "checking" : "settled";

/** Offline React Query pauses uncached reads as "pending"; treat them as errors so Home never stalls. */
export const readStatus = (q: { status: QueryStatus; fetchStatus: "fetching" | "paused" | "idle" }): QueryStatus =>
  q.status === "pending" && q.fetchStatus === "paused" ? "error" : q.status;

export function needsLine(state: NeedsState, count: number): string | null {
  if (state === "checking") return null;
  if (state === "unknown") return "Couldn't check everything.";
  const lead = count === 1 ? "One thing needs" : `${count === 2 ? "Two" : "Three"} things need`;
  return count === 0 ? "Nothing needs you right now." : `${lead} you today.`;
}

export interface NeedsInput<A, B> {
  waiting: number; statuses: QueryStatus[]; checklist: A[] | undefined;
  threads: { name: string; needsReply: boolean; needsReview: boolean }[] | undefined;
  bookings: B[] | undefined; now: string | number; zone: string;
}

export function needsModel<A extends { status: string }, B extends { startsAt: string }>(input: NeedsInput<A, B>) {
  const { zone } = input;
  const next = input.bookings?.[0];
  const actions = input.checklist?.filter((item) => item.status === "action") ?? [];
  const people = input.threads?.filter((t) => t.needsReply || t.needsReview).map((t) => t.name) ?? [];
  const nextToday = next ? zonedDateKey(next.startsAt, zone) === zonedDateKey(input.now, zone) : false;
  const count = (input.waiting > 0 ? 1 : 0) + (actions.length > 0 ? 1 : 0) + (nextToday ? 1 : 0);
  return { next, zone, actions, people, state: needsState(input.statuses), count };
}

export function nextTitle(startsAt: string, now: string | number, zone: string): string {
  const today = zonedDateKey(now, zone);
  const day = zonedDateKey(startsAt, zone);
  const when = day === today ? "today" : day === addDays(today, 1) ? "tomorrow" : formatDay(startsAt, zone);
  return `Next: ${when} at ${formatTime(startsAt, zone)}`;
}

export const formatWeekChange = (percent: number) => `${formatNumber(Math.abs(percent))}%`;
export const resourceTone = (id: string, resources: { id: string }[] | undefined): "accent" | "neutral" =>
  resources?.[0]?.id === id ? "accent" : "neutral";

export const dayHeading = (dayKey: string, todayKey: string): string =>
  dayKey === todayKey ? "Later today"
    : dayKey === addDays(todayKey, 1) ? "Tomorrow" : (formatDateKey(dayKey, "long").split(",")[0] ?? dayKey);

export interface DayGroup<T> { key: string; heading: string; items: T[] }

export function groupByDay<T extends { startsAt: string }>(items: T[], now: string | number, zone: string): DayGroup<T>[] {
  const todayKey = zonedDateKey(now, zone);
  const days = new Map<string, DayGroup<T>>();
  for (const item of items) {
    const key = zonedDateKey(item.startsAt, zone);
    const day = days.get(key);
    if (day) day.items.push(item);
    else days.set(key, { key, heading: dayHeading(key, todayKey), items: [item] });
  }
  return [...days.values()];
}

/** Fires on each wall-clock minute boundary, re-armed from `Date.now()` to avoid drift. */
export function subscribeMinute(onChange: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const arm = () => { timer = setTimeout(() => { arm(); onChange(); }, 60_000 - (Date.now() % 60_000)); };
  arm();
  return () => clearTimeout(timer);
}

export const currentMinute = () => Math.floor(Date.now() / 60_000) * 60_000;
export const useNowMinute = (): number | null => useSyncExternalStore(subscribeMinute, currentMinute, () => null);
export const nextCutoff = (cutoff: string, now: number | null, zone: string): string =>
  now === null || zonedDateKey(now, zone) === zonedDateKey(cutoff, zone) ? cutoff : new Date(now).toISOString();
export const weekStripQuery = (monday: string, zone: string): BookingListQuery => ({
  from: startOfZonedDay(monday, zone).toISOString(),
  to: startOfZonedDay(addDays(monday, 7), zone).toISOString(),
});

export interface StripDay { key: string; count: number; known: "exact" | "atLeast" | "unknown" }

export function weekStripDays(list: ListResult<BookingView>, days: string[], zone: string): StripDay[] {
  const counts = new Map<string, number>();
  for (const b of list.items) { const k = zonedDateKey(b.startsAt, zone); counts.set(k, (counts.get(k) ?? 0) + 1); }
  const last = list.items.at(-1);
  const lastKey = list.incomplete ? (last ? zonedDateKey(last.startsAt, zone) : "") : null;
  return days.map((key) => ({
    key, count: counts.get(key) ?? 0,
    known: lastKey === null || key < lastKey ? "exact" : key === lastKey ? "atLeast" : "unknown",
  }));
}

export const appointmentsPhrase = (day: StripDay): string => {
  if (day.known === "unknown") return ", appointments not checked";
  if (day.count === 0) return "";
  const suffix = day.count === 1 && day.known === "exact" ? "" : "s";
  return `, ${day.count}${day.known === "atLeast" ? "+" : ""} appointment${suffix}`;
};

export const WALLET_CAPTION =
  "Prepaid, so no surprise bills: a message the balance can't cover waits for a top-up, and fails if none comes in time.";

export function walletAmount(amountMinor: number, currency: string): string {
  const code = currency.toUpperCase();
  const digits = currencyDigits(code);
  return formatMoney(amountMinor / 10 ** digits, code, digits);
}
