// UI audit U2 (calendar): copy, past days, week labels, offline, embed box, Google Calendar card.
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoogleCalendarCard } from "../src/components/account/google-calendar-card";
import { firstBookableDay } from "../src/components/calendar/booking-dialog";
import { BookingPageCard } from "../src/components/calendar/booking-page-card";
import { CalendarView, openingView, WeekView } from "../src/components/calendar/calendar-view";
import type { BookingPageSummary, CalendarConnection, ResourceSummary } from "../src/lib/api";
import { addDays, startOfZonedDay } from "../src/lib/time";
import { has, lacks, renderClean, uuid } from "./dashboard-kit";
import { keys } from "./helpers/render";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => search.params, useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/calendar",
}));
const ZONE = "America/Chicago", studio: ResourceSummary = { id: uuid(1), name: "Studio", timeZone: ZONE, slotLengthMinutes: 60 };
const empty = { items: [], incomplete: false, loaded: 0 };
const range = (from: string, days: number) => ({
  resourceId: studio.id, from: startOfZonedDay(from, ZONE).toISOString(), to: startOfZonedDay(addDays(from, days), ZONE).toISOString(),
});
const seedEmpty = (from: string, days = 1, slots: unknown[] = []) => (c: QueryClient) => {
  c.setQueryData(keys.bookings(range(from, days)), empty);
  c.setQueryData(keys.slots({ ...range(from, days), zone: ZONE }), { resourceId: studio.id, timeZone: ZONE, zone: ZONE, slots });
};
const cal = (fill: (c: QueryClient) => void, params: Record<string, string> = {}) => {
  search.params = new URLSearchParams({ calendar: studio.id, ...params });
  return renderClean(h(CalendarView), {
    fill: (c) => { c.setQueryData(keys.resources, [studio]); c.setQueryData(keys.bookingPages, []); fill(c); },
  });
};

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-21T15:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); onlineManager.setOnline(true); });

describe("calendar UI (U2, V-3..V-10)", () => {
  it("handles copy, past/empty/offline days, week view, and firstBookableDay", () => {
    expect(cal(seedEmpty("2026-10-21"))).not.toMatch(/showroom|repair intake/i);
    const past = cal(seedEmpty("2026-10-20"), { date: "2026-10-20" });
    has(past, "Nothing was booked"); lacks(past, "Pick an open time");
    const emptyDay = cal(seedEmpty("2026-10-22"), { date: "2026-10-22" });
    has(emptyDay, "Nothing booked yet"); expect(emptyDay).not.toMatch(/Pick an open time|Week of/);
    onlineManager.setOnline(false);
    const off = cal(() => undefined); has(off, "You look offline"); lacks(off, 'aria-label="Loading day"');
    expect([firstBookableDay("2026-10-19", "2026-10-21"), firstBookableDay("2026-10-23", "2026-10-21")])
      .toEqual(["2026-10-21", "2026-10-23"]);
    const weekOpen = cal((c) => { seedEmpty("2026-10-21")(c); seedEmpty("2026-10-19", 7)(c); });
    has(weekOpen, "Week of Mon, Oct 19"); lacks(weekOpen, "Nothing booked yet");
    expect([openingView({ items: [{}] }, false), openingView({ items: [] }, false), openingView(undefined, false),
      openingView(undefined, true)]).toEqual(["day", "week", null, "day"]);
    search.params = new URLSearchParams();
    const slot = { startsAt: "2026-10-21T20:00:00.000Z", endsAt: "2026-10-21T21:00:00.000Z", localStart: "2026-10-21T20:00:00" };
    const wHtml = renderClean(h(WeekView, { resource: studio, weekStart: "2026-10-19", today: "2026-10-21", onOpenDay: () => undefined }),
      { fill: seedEmpty("2026-10-19", 7, [slot]) });
    expect([...wHtml.matchAll(/data-day-status="([^"]+)"/g)].map((m) => m[1]))
      .toEqual(["No bookings", "No bookings", "Open", "No open times", "No open times", "No open times", "No open times"]);
    lacks(wHtml, ">Free<");
  });

  it("renders embed box, unnamed calendars, notices, and waiting grant state", () => {
    const page: BookingPageSummary = {
      id: uuid(9), title: "Book a visit", description: null, published: true, disclosureVersion: "1", resourceIds: [studio.id],
      publicKey: "pk", bookingUrl: "https://book.example/pk", embedIframe: "<iframe></iframe>",
      embedScript: '<div data-zs-booking="pk"></div>\n<script src="https://book.example/embed.js" async></script>',
    };
    const unnamed: ResourceSummary = { ...studio, id: uuid(2), name: null };
    const conn = (status: CalendarConnection["status"]): CalendarConnection => ({
      id: uuid(21), provider: "google", resourceId: unnamed.id, calendarId: "primary", accountEmail: "owner@example.com",
      status, lastSyncedAt: null, lastError: null, createdAt: "2026-10-20T12:00:00.000Z",
    });
    const card = (fill: (c: QueryClient) => void, notice: Parameters<typeof GoogleCalendarCard>[0]["notice"] = null, staff = false) =>
      renderClean(h(GoogleCalendarCard, { notice, onNotice: () => undefined }), {
        staff, fill: (c) => { c.setQueryData(keys.resources, [studio, unnamed]); c.setQueryData(keys.calendarPending, null); fill(c); },
      });
    expect(renderClean(h(BookingPageCard), { fill: (c) => c.setQueryData(keys.bookingPages, [page]) }))
      .toMatch(/<textarea[^>]*class="[^"]*field-sizing-content/);
    for (const s of ["active", "disconnecting"] as const) {
      const html = card((c) => c.setQueryData(keys.calendarConnections, [conn(s)]));
      expect(html).not.toMatch(/null|<h3[^>]*><\/h3>/); expect(html).toMatch(/<h3[^>]*>Unnamed calendar<\/h3>/);
    }
    has(card((c) => c.setQueryData(keys.calendarConnections, [])), '<span class="sr-only"> Unnamed calendar</span>');
    expect(card((c) => c.setQueryData(keys.calendarConnections, []),
      { tone: "error", message: "That connection request expired. Connect again." })).toMatch(/<button[^>]*aria-label="Dismiss"/);
    const sn = card((c) => c.setQueryData(keys.calendarConnections, []),
      { tone: "error", message: "Google Calendar could not be connected. Try again from this page." }, true);
    lacks(sn, "Try again from this page."); has(sn, "Ask an owner to connect it.");
    const wait = card((c) => {
      c.setQueryData(keys.calendarConnections, []);
      c.setQueryData(keys.calendarPending, {
        grantId: "g".repeat(43), resourceId: studio.id, accountEmail: "owner@example.com", expiresAt: "2026-10-21T16:00:00.000Z",
      });
    });
    const row = /<li[^>]*aria-labelledby="gcal-[^"]*000000000001-name"[\s\S]*?<\/li>/.exec(wait)?.[0] ?? "";
    has(row, "Waiting for confirmation"); expect(row).not.toMatch(/>Connect</);
  });
});
