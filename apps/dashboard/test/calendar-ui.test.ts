// UI audit U2 (calendar), booking.md B-29..B-43, BC-8..BC-9, P-24, G-2..G-9: Calendar UI, sync, and booking helpers.
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { createElement as h } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarConnection } from "@zs/contracts";
import { GoogleCalendarCard } from "../src/components/account/google-calendar-card";
import { cancelBookingMessage, cancelledToast } from "../src/components/calendar/booking-cancel-dialog";
import { customerChangeMessage } from "../src/components/calendar/booking-customer-dialog";
import { firstBookableDay } from "../src/components/calendar/booking-dialog";
import { bookingOutcomeMessage, canMarkOutcome, outcomeLabel, outcomeToast } from "../src/components/calendar/booking-outcome";
import { BookingPageCard } from "../src/components/calendar/booking-page-card";
import { CalendarView, openingView, WeekView } from "../src/components/calendar/calendar-view";
import { ApiError, CALENDAR_UNAVAILABLE, defaultMessage, demoError, type BookingPageSummary, type BookingView } from "../src/lib/api";
import { pageFieldFromIssuePath, readBookingPageForm, toBookingPageForm } from "../src/lib/booking-page-form";
import {
  busyTimesChanged, CANCELLED_MESSAGE, CONFIRM_EXPIRED_MESSAGE, confirmErrorNotice, connectErrorMessage, CONNECTED_MESSAGE,
  currentConnection, disconnectingStatus, GOOGLE_ACCESS_URL, GRANT_CHANGED_MESSAGE, RETURN_REASONS, returnNotice,
} from "../src/lib/calendar-sync";
import { bookingTitle } from "../src/lib/resources";
import { addDays, startOfZonedDay } from "../src/lib/time";
import { calConnFixture, has, lacks, lacksRe, matches, renderClean, renderData, studioResource, uuid } from "./dashboard-kit";
import { failQuery, keys } from "./helpers/render";

const search = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => search.params, useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/calendar",
}));
const studio = studioResource(), ZONE = studio.timeZone;
const range = (from: string, days = 1) => ({
  resourceId: studio.id, from: startOfZonedDay(from, ZONE).toISOString(), to: startOfZonedDay(addDays(from, days), ZONE).toISOString(),
});
const seedDay = (from: string, days = 1, items: BookingView[] = [], slots: unknown[] = []) => (c: QueryClient) => {
  c.setQueryData(keys.bookings(range(from, days)), { items, incomplete: false, loaded: items.length });
  c.setQueryData(keys.slots({ ...range(from, days), zone: ZONE }), { resourceId: studio.id, timeZone: ZONE, zone: ZONE, slots });
};
const cal = (fill: (c: QueryClient) => void, params: Record<string, string> = {}) => {
  search.params = new URLSearchParams({ calendar: studio.id, ...params });
  return renderClean(h(CalendarView), {
    fill: (c) => { c.setQueryData(keys.resources, [studio]); c.setQueryData(keys.bookingPages, []); fill(c); },
  });
};
const bk = (n: number, extra: Partial<BookingView> = {}): BookingView => ({
  id: uuid(100 + n), tenantId: uuid(2), resourceId: studio.id,
  startsAt: `2026-10-21T${15 + n}:00:00.000Z`, endsAt: `2026-10-21T${16 + n}:00:00.000Z`,
  occupiedStartsAt: `2026-10-21T${15 + n}:00:00.000Z`, occupiedEndsAt: `2026-10-21T${16 + n}:00:00.000Z`,
  bufferBeforeMinutes: 0, bufferAfterMinutes: 0, status: "confirmed", createdAt: "2026-10-20T12:00:00.000Z",
  source: "owner", intakeItemId: null, customer: null, ...extra,
});

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-21T15:00:00.000Z")); });
afterEach(() => { vi.useRealTimers(); onlineManager.setOnline(true); });

describe("calendar UI, sync, and booking helpers (U2, V-3..V-10, B-29..B-43, BC-8..BC-9, P-24, G-2..G-9)", () => {
  it("renders calendar views, booking controls, embed box, and Google Calendar card", () => {
    lacksRe(cal(seedDay("2026-10-21")), /showroom|repair intake/i);
    const past = cal(seedDay("2026-10-20"), { date: "2026-10-20" }), emptyDay = cal(seedDay("2026-10-22"), { date: "2026-10-22" });
    has(past, "Nothing was booked"); lacks(past, "Pick an open time");
    has(emptyDay, "Nothing booked yet"); lacksRe(emptyDay, /Pick an open time|Week of/);
    onlineManager.setOnline(false);
    const off = cal(() => undefined); has(off, "You look offline"); lacks(off, 'aria-label="Loading day"');
    onlineManager.setOnline(true);
    const weekOpen = cal((c) => { seedDay("2026-10-21")(c); seedDay("2026-10-19", 7)(c); });
    has(weekOpen, "Week of Mon, Oct 19"); lacks(weekOpen, "Nothing booked yet");
    expect([firstBookableDay("2026-10-19", "2026-10-21"), firstBookableDay("2026-10-23", "2026-10-21"),
      openingView({ items: [{}] }, false), openingView({ items: [] }, false), openingView(undefined, false), openingView(undefined, true)])
      .toEqual(["2026-10-21", "2026-10-23", "day", "week", null, "day"]);
    search.params = new URLSearchParams();
    const slot = { startsAt: "2026-10-21T20:00:00.000Z", endsAt: "2026-10-21T21:00:00.000Z", localStart: "2026-10-21T20:00:00" };
    const wHtml = renderClean(h(WeekView, { resource: studio, weekStart: "2026-10-19", today: "2026-10-21", onOpenDay: () => undefined }),
      { fill: seedDay("2026-10-19", 7, [], [slot]) });
    expect([...wHtml.matchAll(/data-day-status="([^"]+)"/g)].map((m) => m[1]))
      .toEqual(["No bookings", "No bookings", "Open", "No open times", "No open times", "No open times", "No open times"]);
    lacks(wHtml, ">Free<");

    const ana = { contactId: uuid(7), name: "Ana Ruiz", status: "linked" as const };
    const calItems = (items: BookingView[]) => cal(seedDay("2026-10-21", 1, items));
    matches(calItems([bk(0), bk(1, { customer: ana })]),
      /aria-label="Link a customer for \d{1,2}:\d{2} [AP]M"/, /aria-label="Change customer for \d{1,2}:\d{2} [AP]M"/);
    const unlinked = calItems([bk(0)]), linked = calItems([bk(0, { customer: ana })]);
    const web = calItems([bk(0, { source: "website", intakeItemId: uuid(9), customer: { ...ana, name: "Linnea Castellanos" } })]);
    has(unlinked, "No customer linked", "Link a customer", "Cancel booking"); lacks(unlinked, "Change customer");
    matches(unlinked, /aria-label="Cancel booking at \d{1,2}:\d{2} [AP]M"/);
    has(linked, "Ana Ruiz", "Change customer"); lacksRe(linked, /Link a customer|No customer linked/);
    has(web, "Linnea Castellanos", "Cancel booking"); lacksRe(web, /Link a customer|Change customer/);
    lacks(calItems([bk(0, { startsAt: "2026-10-21T09:00:00.000Z", endsAt: "2026-10-21T10:00:00.000Z" })]), "Cancel booking");
    const stale = customerChangeMessage(demoError("Conflict", { reason: "stale_revision", currentRevision: 3 }))!;
    matches(stale, /customer changed/i); lacksRe(stale, /deal/i);
    matches(customerChangeMessage(demoError("Conflict", { reason: "intake_booking" }))!, /website/i);
    matches(customerChangeMessage(demoError("NotFound"))!, /no longer on file/i);
    expect(customerChangeMessage(new ApiError("server", "x", 500))).toBeUndefined();

    const page: BookingPageSummary = {
      id: uuid(9), title: "Book a visit", description: null, published: true, disclosureVersion: "1", resourceIds: [studio.id],
      publicKey: "pk", bookingUrl: "https://book.example/pk", embedIframe: "<iframe></iframe>",
      embedScript: '<div data-zs-booking="pk"></div>\n<script src="https://book.example/embed.js" async></script>',
    };
    const unnamed = studioResource(uuid(2), null);
    type Notice = Parameters<typeof GoogleCalendarCard>[0]["notice"];
    const card = (conns: unknown[], pending: unknown = null, notice: Notice = null, staff = false) =>
      renderData(h(GoogleCalendarCard, { notice, onNotice: () => undefined }),
        [[keys.resources, [studio, unnamed]], [keys.calendarConnections, conns], [keys.calendarPending, pending]], { staff });
    matches(renderData(h(BookingPageCard), [[keys.bookingPages, [page]]]), /<textarea[^>]*class="[^"]*field-sizing-content/);
    for (const s of ["active", "disconnecting"] as const) {
      const html = card([calConnFixture(uuid(21), unnamed.id, s)]);
      lacksRe(html, /null|<h3[^>]*><\/h3>/); matches(html, /<h3[^>]*>Unnamed calendar<\/h3>/);
    }
    has(card([]), '<span class="sr-only"> Unnamed calendar</span>');
    const expN = { tone: "error" as const, message: "That connection request expired. Connect again." };
    matches(card([], null, expN), /<button[^>]*aria-label="Dismiss"/);
    const sn = card([], null, { tone: "error", message: "Google Calendar could not be connected. Try again from this page." }, true);
    lacks(sn, "Try again from this page."); has(sn, "Ask an owner to connect it.");
    const wait = card([], { grantId: "g".repeat(43), resourceId: studio.id, accountEmail: "owner@example.com",
      expiresAt: "2026-10-21T16:00:00.000Z" });
    const waitRow = /<li[^>]*aria-labelledby="gcal-[^"]*000000000001-name"[\s\S]*?<\/li>/.exec(wait)?.[0] ?? "";
    has(waitRow, "Waiting for confirmation"); lacksRe(waitRow, />Connect</);
  });

  it("says in the Week view that open times could not load, and still shows the bookings", () => {
    const slotsKey = keys.slots({ ...range("2026-10-19", 7), zone: ZONE });
    const slot = { startsAt: "2026-10-22T20:00:00.000Z", endsAt: "2026-10-22T21:00:00.000Z", localStart: "2026-10-22T20:00:00" };
    const week = (breakSlots: (c: QueryClient) => void, today = "2026-10-21") => {
      const html = renderClean(h(WeekView, { resource: studio, weekStart: "2026-10-19", today, onOpenDay: () => undefined }),
        { fill: (c) => { seedDay("2026-10-19", 7, [bk(0)], [slot])(c); breakSlots(c); } });
      return { html, days: [...html.matchAll(/data-day-status="([^"]+)"/g)].map((m) => m[1]) };
    };
    const fail = (error: ApiError) => (c: QueryClient) => failQuery(c, slotsKey, error), server = demoError("Internal");
    const booked = ["No bookings", "No bookings", "1 booked", "No bookings", "No bookings", "No bookings", "No bookings"];

    const failed = week(fail(server));
    matches(failed.html, /role="alert"/, />Try again<\/button>/);
    has(failed.html, `Open times could not load. ${server.message}`);
    expect(failed.days).toEqual(booked);

    has(week(fail(demoError("RateLimited"))).html, `Open times could not load. ${defaultMessage("rate_limited")}`);
    const day = cal((c) => { seedDay("2026-10-21", 1, [bk(0)])(c); failQuery(c, keys.slots({ ...range("2026-10-21"), zone: ZONE }), server); });
    has(day, `<p>${server.message}</p>`);

    const notTheirs = week(fail(demoError("Forbidden")));
    has(notTheirs.html, CALENDAR_UNAVAILABLE); lacks(notTheirs.html, "Try again");

    // A failed refresh keeps the last answer, which may be out of date by now.
    const refresh = week((c) => { c.getQueryCache().find({ queryKey: slotsKey })!.setState({ status: "error", error: server }); });
    has(refresh.html, "Open times could not load."); expect(refresh.days).toEqual(booked);

    const loading = (tries: number) => week((c) => c.getQueryCache().find({ queryKey: slotsKey })!.setState(
      { data: undefined, dataUpdatedAt: 0, status: "pending", fetchStatus: "fetching", errorUpdateCount: tries }));
    for (const html of [loading(0).html, loading(1).html]) lacks(html, 'role="alert"');
    lacks(loading(0).html, "Loading open times"); has(loading(1).html, "Loading open times");

    onlineManager.setOnline(false);
    const offline = week((c) => c.removeQueries({ queryKey: slotsKey }));
    has(offline.html, defaultMessage("network")); expect(offline.days).toEqual(booked);
    onlineManager.setOnline(true);

    // A past week has no open times to show, and a working one no error.
    for (const quiet of [week(fail(server), "2026-10-26"), week(() => undefined)]) lacks(quiet.html, 'role="alert"');
    expect(week(fail(server), "2026-10-25").html).toContain('role="alert"');
  });

  it("checks calendar sync, cancel/outcome/title copy, and booking page form", () => {
    let seq = 10; const OTHER = uuid(2), rn = returnNotice, ce = confirmErrorNotice, bt = busyTimesChanged, cc = currentConnection;
    const row = (status: CalendarConnection["status"], createdAt: string, resourceId = studio.id) =>
      calConnFixture(uuid(++seq), resourceId, status, createdAt);
    const live = row("reauthorize", "2026-10-01T00:00:00.000Z"), newer = row("disconnecting", "2026-10-02T00:00:00.000Z");
    const active = row("active", "2026-10-01T00:00:00.000Z"), synced = { ...active, lastSyncedAt: "2026-10-20T12:00:00.000Z" };
    const at = "Mon, Oct 26 at 10:00 AM", oAt = "Thu, Oct 15 at 10:00 AM", now = Date.parse("2026-10-18T13:00:00.000Z");
    const view = (p: Partial<BookingView> = {}) =>
      bk(0, { startsAt: "2026-10-15T14:00:00.000Z", endsAt: "2026-10-15T14:30:00.000Z", outcome: null, ...p });
    const pg = (c: { title?: string; description?: string | null } = {}) => ({ title: "Book a visit", description: null, ...c });
    const saved = pg({ description: "Pick a time." }), form = { ...toBookingPageForm(saved), title: "Visit us" };
    const padded = pg({ description: "  Old text  " }), rb = readBookingPageForm, btit = bookingTitle;
    expect([
      cc([newer, live, row("disconnected", "2026-10-03T00:00:00.000Z")], studio.id),
      cc([row("disconnecting", "2026-10-01T00:00:00.000Z"), newer], studio.id),
      cc([row("disconnected", "2026-10-03T00:00:00.000Z")], studio.id), cc([row("active", "2026-10-03T00:00:00.000Z", OTHER)], studio.id),
      rn("connected", null), rn("error", "browser_mismatch"), rn("error", "denied")?.message,
      rn(null, null), rn("maybe", null), rn("confirm", null), rn("confirm", "denied"), CONFIRM_EXPIRED_MESSAGE, CANCELLED_MESSAGE,
      ce(new ApiError("not_found", "x", 404)), ce(new ApiError("conflict", "x", 409, "Conflict", { reason: "conflict" })),
      ce(new ApiError("forbidden", "x", 403)), ce(new ApiError("conflict", "x", 409, "Conflict", { reason: "grant_changed" })),
      ce(new ApiError("validation", "Some details need another look.", 400)),
      connectErrorMessage(new ApiError("not_found", "x", 404)), connectErrorMessage(new ApiError("forbidden", "x", 403)),
      connectErrorMessage(new ApiError("network", "You look offline.")),
      bt([active], [synced]), bt([synced], [{ ...synced, status: "disconnecting" }]),
      bt([{ ...synced, status: "disconnecting" }], [{ ...synced, status: "disconnected" }]),
      bt([synced], []), bt([], [synced]), bt([active], [active, { ...synced, id: OTHER }]),
      bt([synced], [{ ...synced }]), bt([synced], [row("active", "2026-10-02T00:00:00.000Z", OTHER), synced]),
      bt([], [row("active", "2026-10-02T00:00:00.000Z", OTHER)]), disconnectingStatus(null), new URL(GOOGLE_ACCESS_URL).origin,
      canMarkOutcome(view(), now), canMarkOutcome(view({ outcome: "no_show" }), now),
      canMarkOutcome(view({ startsAt: new Date(now).toISOString() }), now),
      canMarkOutcome(view({ startsAt: "2026-10-19T14:00:00.000Z" }), now), canMarkOutcome(view({ status: "cancelled" }), now),
      cancelledToast(at, "Ana Ruiz", "queued"), cancelledToast(at, "Ana Ruiz", "off"), cancelledToast(at, null, "no_email"),
      cancelledToast(at, null, "no_customer"), cancelledToast(at, null, "already_cancelled"),
      cancelBookingMessage(demoError("Conflict", { reason: "booking_over" })), cancelBookingMessage(demoError("NotFound")),
      cancelBookingMessage(new ApiError("network", "offline")),
      outcomeLabel("completed"), outcomeLabel("no_show"), outcomeToast(oAt, "completed", true), outcomeToast(oAt, "no_show", true),
      outcomeToast(oAt, "completed", false), outcomeToast(oAt, "no_show", false),
      bookingOutcomeMessage(demoError("Conflict", { reason: "booking_not_started" })),
      bookingOutcomeMessage(demoError("Conflict", { reason: "booking_cancelled" })),
      bookingOutcomeMessage(demoError("NotFound")), bookingOutcomeMessage(new ApiError("network", "offline")),
      btit({ title: "Ring sizing", source: "owner" }, { name: "Consultation" }),
      btit({ title: null, source: "website" }, { name: "Free intro session" }),
      btit({ source: "owner" }, { name: "Showroom appointments" }),
      btit({ title: "  ", source: "website" }, { name: null }), btit({ source: "owner" }, undefined),
      toBookingPageForm(pg()), toBookingPageForm(saved), rb(saved, toBookingPageForm(saved)),
      rb(pg(), { title: " Book a visit ", description: "  Pick a time.  " }), rb(pg(), { title: "Visit us", description: "" }),
      rb(saved, form), rb(pg({ description: "Walk-ins welcome." }), form), rb(padded, { ...toBookingPageForm(padded), title: "Visit us" }),
      rb(saved, { title: saved.title, description: "   " }), rb(pg(), { title: "Visit", description: "x".repeat(2000) }).ok,
      pageFieldFromIssuePath("changes.title"), pageFieldFromIssuePath("changes.description"), pageFieldFromIssuePath("pageId"),
    ]).toEqual([
      live, newer, null, null, { tone: "success", message: CONNECTED_MESSAGE },
      { tone: "error", message: "Finish connecting in the same browser you started in. Try again from this page." },
      "Google access was not allowed. Nothing changed.", null, null, null, null,
      "That connection request expired. Connect again.", "Nothing was connected.",
      { tone: "error", message: CONFIRM_EXPIRED_MESSAGE }, { tone: "error", message: RETURN_REASONS.conflict },
      { tone: "error", message: RETURN_REASONS.forbidden }, { tone: "error", message: GRANT_CHANGED_MESSAGE },
      { tone: "error", message: "Some details need another look." }, "Google Calendar is not set up on this server yet.",
      "Only an owner can connect calendars.", "You look offline.",
      true, true, true, true, true, true, false, false, false,
      { message: "Removing its busy times. Events already added stay in Google.", stuck: false }, "https://myaccount.google.com",
      true, true, true, false, false,
      `Cancelled ${at}. An email to Ana Ruiz is queued.`, `Cancelled ${at}. No email was sent.`,
      `Cancelled ${at}. The customer has no email on file, so nothing was sent.`, `Cancelled ${at}.`, `${at} was already cancelled.`,
      expect.stringMatching(/already over/), expect.stringMatching(/no longer on file/), undefined,
      "Completed", "No-show", `Marked ${oAt} completed. A review request can follow.`,
      `Marked ${oAt} as a no-show. A review request that has not gone out yet will not be sent.`,
      `${oAt} was already marked completed.`, `${oAt} was already marked no-show.`,
      expect.stringMatching(/not started/), expect.stringMatching(/cancelled/), expect.stringMatching(/no longer on file/), undefined,
      { text: "Ring sizing", fromService: false }, { text: "Free intro session", fromService: true },
      { text: "Showroom appointment", fromService: true }, { text: "Website booking", fromService: false },
      { text: "Appointment", fromService: false },
      { title: "Book a visit", description: "" }, { title: "Book a visit", description: "Pick a time." }, { ok: true, changes: {} },
      { ok: true, changes: { description: "Pick a time." } }, { ok: true, changes: { title: "Visit us" } },
      { ok: true, changes: { title: "Visit us" } }, { ok: true, changes: { title: "Visit us", description: "Pick a time." } },
      { ok: true, changes: { title: "Visit us" } }, { ok: true, changes: { description: null } }, true, "title", "description", null,
    ]);
    for (const r of ["denied", "exchange_failed", "no_refresh_token", "scope_missing", "forbidden", "conflict",
      "browser_mismatch", "invalid_state", "unavailable"]) expect(RETURN_REASONS[r], r).toMatch(/^[A-Z].*\.$/);
    for (const r of ["something_new", "toString"]) {
      expect(rn("error", r)).toMatchObject({ tone: "error", message: expect.stringMatching(/could not be connected/) });
    }
    for (const err of [new ApiError("network", "You look offline."), new ApiError("server", "x", 503),
      new ApiError("invalid_response", "x", 200), new Error("boom")]) expect(ce(err)).toBeNull();
    for (const c of ["google_403", "google_network", "run_deadline", "token_unreadable"]) {
      const s = disconnectingStatus(c); expect(s.stuck, c).toBe(true);
      matches(s.message, /^[A-Z].*still block slots.*\.$/); lacksRe(s.message, /Removing/);
    }
    matches(disconnectingStatus("token_unreadable").message, /could not read the saved Google access/, /cannot confirm/);
    lacksRe(disconnectingStatus("token_unreadable").message, /has not ended/);
    matches(disconnectingStatus("google_403").message, /Google has not confirmed the disconnect/);
    for (const [f, field] of [[{ title: "  ", description: "" }, "title"], [{ title: "x".repeat(201), description: "" }, "title"],
      [{ title: "Visit", description: "x".repeat(2001) }, "description"]] as const) {
      expect(rb(pg(), f)).toMatchObject({ ok: false, errors: { [field]: expect.any(String) } });
    }
  });
});
