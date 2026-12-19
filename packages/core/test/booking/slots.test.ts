import { describe, expect, it, vi } from "vitest";
import type { BookingBusyInterval, BookingResource, GetAvailableSlotsInput } from "@zs/contracts";
import { getAvailableSlots } from "../../src/index.js";

const TID = "11111111-1111-4111-8111-111111111111", RID = "22222222-2222-4222-8222-222222222222";
const ts = (d: number, h = 0, m = 0, ms = 0) =>
  `2026-10-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.${String(ms).padStart(3, "0")}Z`;
const T0 = ts(1), MON = ts(19), TUE = ts(20);
const win = (weekday: number, startMinute: number, endMinute: number) => ({ weekday, windows: [{ startMinute, endMinute }] });
const res = (ov: Partial<BookingResource> = {}): BookingResource => ({
  tenantId: TID, id: RID, timeZone: "UTC", weekly: [win(1, 540, 720)], overrides: [],
  slotLengthMinutes: 30, slotStepMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0,
  minimumNoticeMinutes: 0, bookingHorizonMinutes: 525600, ...ov,
});
const input = (r: BookingResource, startsAt: string, endsAt: string, busy: BookingBusyInterval[] = []): GetAvailableSlotsInput =>
  ({ resource: r, range: { startsAt, endsAt }, busy });
const clk = (iso: string) => ({ clock: { now: () => new Date(iso) } });
const starts = (v: GetAvailableSlotsInput, now = T0) => getAvailableSlots(v, clk(now)).slots.map((s) => s.startsAt);
const day = (from: string, to: string) => input(res(), from, to);
const ext = (s: string, e: string): BookingBusyInterval => ({ kind: "external", tenantId: TID, resourceId: RID, startsAt: s, endsAt: e });
const bk = (s: string, e: string, b: number, a: number): BookingBusyInterval =>
  ({ kind: "booking", tenantId: TID, resourceId: RID, startsAt: s, endsAt: e, bufferBeforeMinutes: b, bufferAfterMinutes: a });
const failCode = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as { code?: string }).code; } return "no error"; };

describe("B-2/B-3/B-4 boundary", () => {
  it.each(["utc", "GMT", "EST5EDT", "+05:00", "Mars/Olympus", "America/Nowhere"])("rejects zone %s", (timeZone) => {
    expect(failCode(() => getAvailableSlots(input(res({ timeZone }), MON, TUE), clk(T0)))).toBe("ValidationFailed");
  });

  it.each([
    ["unknown field", { ...day(MON, TUE), extra: 1 }],
    ["range over 31 days", day(T0, "2026-11-01T00:00:00.001Z")],
    ["impossible override date", input(res({ overrides: [{ date: "2026-02-30", windows: [] }] }), MON, TUE)],
    ["duplicate weekday", input(res({ weekly: [{ weekday: 1, windows: [] }, { weekday: 1, windows: [] }] }), MON, TUE)],
    ["zero step", input(res({ slotStepMinutes: 0 }), MON, TUE)],
    ["fractional length", input(res({ slotLengthMinutes: 1.5 }), MON, TUE)],
    ["instant without ms", day("2026-10-19T00:00:00Z", TUE)],
    ["range in year 0000", day("0000-12-31T00:00:00.000Z", "0001-01-01T00:00:00.000Z")],
    ["busy in year 0000", input(res(), "0001-01-01T00:00:00.000Z", "0001-01-02T00:00:00.000Z",
      [ext("0000-12-31T23:00:00.000Z", "0001-01-01T10:00:00.000Z")])],
    ["foreign busy entry", input(res(), MON, TUE, [{ ...ext(ts(19, 9), ts(19, 10)), tenantId: RID }])],
  ])("rejects %s", (_name, v) => {
    expect(failCode(() => getAvailableSlots(v as GetAvailableSlotsInput, clk(T0)))).toBe("ValidationFailed");
  });

  it("handles lowercase IANA, Etc/GMT+5, ID lowercasing, single clock read, extreme instants and 31d/1m perf", () => {
    const ny = getAvailableSlots(input(res({ timeZone: "america/new_york" }), ts(19, 13), ts(19, 14)), clk(T0));
    expect([ny.timeZone, ny.slots.map((s) => s.startsAt)]).toEqual(["america/new_york", [ts(19, 13), ts(19, 13, 30)]]);
    expect(starts(input(res({ timeZone: "Etc/GMT+5" }), ts(19, 14), ts(19, 15)))).toEqual([ts(19, 14), ts(19, 14, 30)]);
    const upper = { ...res(), tenantId: TID.toUpperCase(), id: RID.toUpperCase() };
    expect(getAvailableSlots(input(upper, ts(19, 9), ts(19, 9, 30)), clk(T0)).resourceId).toBe(RID);
    const now = vi.fn(() => new Date(T0));
    getAvailableSlots(day(MON, TUE), { clock: { now } });
    expect(now).toHaveBeenCalledTimes(1);
    expect(failCode(() => getAvailableSlots(day(MON, TUE), { clock: { now: () => new Date(Number.NaN) } }))).toBe("ValidationFailed");

    const all = (ov: Partial<BookingResource> = {}) => res({ weekly: [1, 2, 3, 4, 5, 6, 7].map((d) => win(d, 0, 1440)), ...ov });
    expect(starts(input(all(), "0001-01-01T00:00:00.000Z", "0001-01-01T01:00:00.000Z"), "0001-01-01T00:00:00.000Z"))
      .toEqual(["0001-01-01T00:00:00.000Z", "0001-01-01T00:30:00.000Z"]);
    expect(starts(input(all(), "9999-12-31T23:00:00.000Z", "9999-12-31T23:59:59.999Z"), "9999-12-31T00:00:00.000Z"))
      .toEqual(["9999-12-31T23:00:00.000Z"]);
    const t0 = globalThis.performance.now();
    const perfRes = all({ slotLengthMinutes: 1, slotStepMinutes: 1, timeZone: "America/New_York" });
    expect(getAvailableSlots(input(perfRes, ts(15), "2026-11-15T00:00:00.000Z"), clk(T0)).slots).toHaveLength(31 * 1440);
    expect(globalThis.performance.now() - t0).toBeLessThan(2000);
  });
});

describe("B-5..B-16 schedule, DST, bounds and busy data", () => {
  it.each([
    ["merges overlapping windows", res({ slotLengthMinutes: 60,
      weekly: [{ weekday: 1, windows: [{ startMinute: 600, endMinute: 660 }, { startMinute: 540, endMinute: 610 }] }] }),
    MON, TUE, T0, [ts(19, 9), ts(19, 9, 30), ts(19, 10)]],
    ["joins across midnight", res({ slotLengthMinutes: 60, weekly: [win(2, 0, 60), win(1, 1380, 1440)] }),
      MON, ts(21), T0, [ts(19, 23), ts(19, 23, 30), ts(20)]],
    ["empty override closes date", res({ weekly: [win(1, 540, 600), win(2, 540, 600)], overrides: [{ date: "2026-10-19", windows: [] }] }),
      MON, ts(21), T0, [ts(20, 9), ts(20, 9, 30)]],
    ["missing weekday empty", res(), TUE, ts(21), T0, []],
    ["45m step in IST (+05:30)", res({ timeZone: "Asia/Kolkata", slotStepMinutes: 45, weekly: [win(1, 540, 690)] }),
      MON, TUE, T0, [ts(19, 3, 30), ts(19, 4, 15), ts(19, 5)]],
    ["spring gap elapsed duration", res({ timeZone: "America/New_York", slotLengthMinutes: 90, weekly: [win(7, 60, 240)] }),
      "2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z", "2026-03-01T00:00:00.000Z",
      ["2026-03-08T06:00:00.000Z", "2026-03-08T06:30:00.000Z"]],
    ["European fall overlap", res({ timeZone: "Europe/London", weekly: [win(7, 60, 90)] }),
      ts(25), ts(26), T0, [ts(25), ts(25, 1)]],
  ])("%s", (_name, r, from, to, now, exp) => { expect(starts(input(r, from, to), now)).toEqual(exp); });

  it("enforces range end, notice and horizon millisecond bounds", () => {
    expect([starts(day(ts(19, 9), ts(19, 10))), starts(day(ts(19, 9), "2026-10-19T09:59:59.999Z"))])
      .toEqual([[ts(19, 9), ts(19, 9, 30)], [ts(19, 9)]]);
    const notice = input(res({ minimumNoticeMinutes: 60 }), ts(19, 9), ts(19, 10));
    expect([starts(notice, ts(19, 8)), starts(notice, ts(19, 8, 0, 1))]).toEqual([[ts(19, 9), ts(19, 9, 30)], [ts(19, 9, 30)]]);
    expect(starts(day(ts(19, 9), ts(19, 10)), ts(19, 9))).toEqual([ts(19, 9), ts(19, 9, 30)]);
    const hz = input(res({ bookingHorizonMinutes: 90 }), ts(19, 9), ts(19, 12));
    expect([starts(hz, ts(19, 8)), starts(hz, "2026-10-19T07:59:59.999Z"), starts(hz, ts(19, 7, 30))])
      .toEqual([[ts(19, 9)], [ts(19, 9)], []]);
    expect(starts(input(res({ bookingHorizonMinutes: 0 }), ts(19, 9), ts(19, 12)), ts(19, 9))).toEqual([]);
    expect(starts(input(res({ bookingHorizonMinutes: 60, minimumNoticeMinutes: 60 }), ts(19, 9), ts(19, 12)), ts(19, 8))).toEqual([]);
  });

  it("applies pre/post/saved/cross-midnight buffers and unions duplicate busy entries without mutation", () => {
    const pre = res({ bufferBeforeMinutes: 30 });
    expect(starts(input(pre, ts(19, 9), ts(19, 10), [ext(ts(19, 8), ts(19, 8, 30))]))).toEqual([ts(19, 9), ts(19, 9, 30)]);
    expect(starts(input(pre, ts(19, 9), ts(19, 10), [ext(ts(19, 8), ts(19, 8, 30, 1))]))).toEqual([ts(19, 9, 30)]);
    const after = res({ bufferAfterMinutes: 15, weekly: [win(1, 1380, 1440)] });
    expect(starts(input(after, ts(19, 23), TUE, [ext(ts(20, 0, 10), ts(20, 0, 20))]))).toEqual([ts(19, 23)]);
    const saved = res({ bufferBeforeMinutes: 15, slotStepMinutes: 15 });
    expect(starts(input(saved, ts(19, 10), ts(19, 11, 15), [bk(ts(19, 10), ts(19, 10, 30), 0, 0)]))).toEqual([ts(19, 10, 45)]);
    expect(starts(input(saved, ts(19, 10), ts(19, 11, 45), [bk(ts(19, 10), ts(19, 10, 30), 0, 30)]))).toEqual([ts(19, 11, 15)]);
    expect(starts(input(res({ weekly: [win(2, 0, 120)] }), TUE, ts(20, 2), [bk(ts(19, 23, 30), TUE, 0, 45)])))
      .toEqual([ts(20, 1), ts(20, 1, 30)]);
    const val = input(res(), ts(19, 9), ts(19, 12), [
      ext(ts(19, 11), ts(19, 11, 30)), ext(ts(19, 9), ts(19, 9, 30)), ext(ts(19, 9), ts(19, 9, 30)), ext(ts(19, 9, 15), ts(19, 10)),
    ]);
    const before = structuredClone(val);
    expect([starts(val), val]).toEqual([[ts(19, 10), ts(19, 10, 30), ts(19, 11, 30)], before]);
  });
});
