// Home view model unit tests: grouping, clock, needs count, rollover, week strip, copy (U3-8, UV-1/22/23/25, D-5).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BookingView } from "../src/lib/api";
import {
  appointmentsPhrase, currentMinute, formatWeekChange, groupByDay, needsLine, needsModel, needsState, nextCutoff,
  nextTitle, readStatus, resourceTone, subscribeMinute, WALLET_CAPTION, walletAmount, weekStripDays, weekStripQuery,
} from "../src/components/home/home-model";
import { NY } from "./fixture-kit";

const quiet = { waiting: 0, approvals: 0, statuses: ["success" as const], checklist: [], threads: [] };
const thursday = { startsAt: "2026-10-22T13:00:00.000Z" };
const at = (startsAt: string) => ({ startsAt }) as BookingView;
const DAYS = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"];

describe("home model", () => {
  afterEach(() => vi.useRealTimers());

  it("groups multi-zone bookings in display zone and names weekdays", () => {
    const days = groupByDay([{ id: "a", startsAt: "2026-10-22T02:30:00.000Z" }, { id: "b", startsAt: "2026-10-22T03:00:00.000Z" },
      { id: "c", startsAt: "2026-10-22T03:30:00.000Z" }, { id: "d", startsAt: "2026-10-22T16:00:00.000Z" }],
    "2026-10-22T02:00:00.000Z", NY);
    expect([days.map((d) => [d.key, d.heading, d.items.map((i) => i.id)]), new Set(days.map((d) => d.key)).size,
      groupByDay([{ startsAt: "2026-10-24T15:00:00.000Z" }], "2026-10-22T14:00:00.000Z", NY).map((d) => d.heading)])
      .toEqual([[["2026-10-21", "Later today", ["a", "b", "c"]], ["2026-10-22", "Tomorrow", ["d"]]], 2, ["Saturday"]]);
  });

  it("ticks minute clock at boundaries, rolls over at midnight, and clears timers", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-21T23:59:30.000"));
    const onChange = vi.fn(), stop = subscribeMinute(onChange);
    vi.advanceTimersByTime(29_999);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect([onChange.mock.calls.length, new Date(currentMinute()).getDate()]).toEqual([1, 22]);
    vi.advanceTimersByTime(60_000);
    expect(onChange).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(5 * 60_000);
    expect([onChange.mock.calls.length, vi.getTimerCount()]).toEqual([2, 0]);

    vi.setSystemTime(new Date("2026-10-21T19:00:00.000Z"));
    let [cutoff, now] = [new Date().toISOString(), currentMinute()];
    const cutoffs = new Set([cutoff]);
    const stop2 = subscribeMinute(() => { now = currentMinute(); cutoff = nextCutoff(cutoff, now, NY); cutoffs.add(cutoff); });
    const snap = () => [groupByDay([thursday], now, NY).map((d) => d.heading),
      needsModel({ ...quiet, bookings: [thursday], now, zone: NY }).count];
    expect(snap()).toEqual([["Tomorrow"], 0]);
    vi.advanceTimersByTime(8 * 60 * 60_000 + 59 * 60_000);
    expect([cutoffs.size, snap()]).toEqual([1, [["Tomorrow"], 0]]);
    vi.advanceTimersByTime(60_000);
    expect([snap(), [...cutoffs]]).toEqual([[["Later today"], 1], ["2026-10-21T19:00:00.000Z", "2026-10-22T04:00:00.000Z"]]);
    stop2();
  });

  it.each([
    [["success", "pending", "success", "success", "success"], "checking", 0, null],
    [["success", "success", "success", "success", "success"], "settled", 0, "Nothing needs you right now."],
    [["success", "success", "success", "success", "success"], "settled", 2, "Two things need you today."],
    [["success", "success", "success", "success", "success"], "settled", 4, "Four things need you today."],
    [["error", "success", "success", "success", "success"], "unknown", 0, "Couldn't check everything."],
    [["pending", "error", "success", "success", "success"], "unknown", 0, "Couldn't check everything."],
  ] as const)("needsState %j -> %s (%i)", (statuses, state, count, line) => {
    expect([needsState([...statuses]), needsLine(state, count)]).toEqual([state, line]);
  });

  it("uses display zone/live clock for needs/cutoff and handles paused reads", () => {
    const model = needsModel({ ...quiet, bookings: [{ startsAt: "2026-10-22T06:00:00.000Z" }], now: "2026-10-22T02:00:00.000Z", zone: NY });
    const cutoff = "2026-10-21T19:00:00.000Z";
    expect([model.zone, model.count,
      needsModel({ ...quiet, approvals: 12, bookings: [thursday], now: Date.parse("2026-10-22T04:00:00.000Z"), zone: NY }).count,
      nextCutoff(cutoff, null, NY), nextCutoff(cutoff, Date.parse("2026-10-22T03:59:00.000Z"), NY),
      nextCutoff(cutoff, Date.parse("2026-10-22T04:00:00.000Z"), NY), readStatus({ status: "pending", fetchStatus: "paused" }),
      readStatus({ status: "pending", fetchStatus: "fetching" }), readStatus({ status: "success", fetchStatus: "paused" }),
      needsState([readStatus({ status: "pending", fetchStatus: "paused" }), "success"])])
      .toEqual([NY, 0, 2, cutoff, cutoff, "2026-10-22T04:00:00.000Z", "error", "pending", "success", "unknown"]);
  });

  it("builds week strip query/counts and formats appointment, change, tone, and wallet copy", () => {
    const query = weekStripQuery("2026-10-19", NY);
    expect(query).toEqual({ from: "2026-10-19T04:00:00.000Z", to: "2026-10-26T04:00:00.000Z" });
    expect(query).not.toHaveProperty("limit");
    const exact = weekStripDays({ items: [at("2026-10-20T14:00:00Z"), at("2026-10-20T15:00:00Z")],
      incomplete: false, loaded: 2 }, DAYS, NY);
    const capped = weekStripDays({ items: [at("2026-10-19T14:00:00Z"), at("2026-10-21T14:00:00Z"), at("2026-10-21T15:00:00Z")],
      incomplete: true, loaded: 3 }, DAYS, NY);
    const [now, res] = [Date.parse("2026-10-22T13:00:00.000Z"), [{ id: "a" }, { id: "b" }]];
    expect([exact[1], exact.every((d) => d.known === "exact"), appointmentsPhrase(exact[1]!), appointmentsPhrase(exact[0]!),
      capped.map((d) => d.known), appointmentsPhrase(capped[2]!), appointmentsPhrase(capped[4]!),
      ["2026-10-22T15:00:00.000Z", "2026-10-23T14:30:00.000Z", "2026-10-29T15:00:00.000Z"].map((s) => nextTitle(s, now, NY)),
      formatWeekChange(1000), formatWeekChange(-33), resourceTone("a", res), resourceTone("b", res), resourceTone("a", undefined),
      walletAmount(3868, "usd"), walletAmount(0, "usd"), walletAmount(500, "eur")]).toEqual([
      { key: "2026-10-20", count: 2, known: "exact" }, true, ", 2 appointments", "",
      ["exact", "exact", "atLeast", "unknown", "unknown", "unknown", "unknown"], ", 2+ appointments", ", appointments not checked",
      ["Next: today at 11:00 AM", "Next: tomorrow at 10:30 AM", "Next: Thu, Oct 29 at 11:00 AM"],
      "1,000%", "33%", "accent", "neutral", "neutral", "$38.68", "$0.00", "€5.00"]);
    expect(WALLET_CAPTION)
      .toBe("Prepaid, so no surprise bills. Emails your plan includes are free; any other message the balance can't cover waits for a top-up, and fails if none comes in time.");
    expect(WALLET_CAPTION).not.toMatch(/\$|€|\d/);
  });
});
