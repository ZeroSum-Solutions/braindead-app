"use client";

import { CaretLeft, CaretRight, Globe, Plus } from "@phosphor-icons/react";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { currentMinute, subscribeMinute } from "@/components/home/home-model";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { EmptyState, ErrorNote, IncompleteNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { bookingCustomerName, type BookingView, type ResourceSummary } from "@/lib/api";
import { useBookings, useResources, useSlots } from "@/lib/queries";
import { bookingTitle, resourceLabel } from "@/lib/resources";
import { useCan } from "@/lib/session";
import { addDays, formatDateKey, formatTime, startOfZonedDay, weekdayOf, zonedDateKey } from "@/lib/time";
import { cn } from "@/lib/utils";
import { FLEX_WRAP, META_CLS, MUTED_CLS, OfflineNote, QueryBody, SlotsError, waitingOffline } from "../customers/shared";
import { BookingCancelDialog } from "./booking-cancel-dialog";
import { BookingCustomerDialog } from "./booking-customer-dialog";
import { BookingDialog } from "./booking-dialog";
import { BookingOutcomeControl, canMarkOutcome, OutcomeBadge, outcomeLabel } from "./booking-outcome";
import { BookingPageCard } from "./booking-page-card";

type View = "day" | "week";
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/, OPENING_WAIT_MS = 4000;
const fromWebsite = (b: BookingView) => b.source === "website";
const dayRange = (start: string, days: number, zone: string) => ({
  from: startOfZonedDay(start, zone).toISOString(), to: startOfZonedDay(addDays(start, days), zone).toISOString(),
});
const linkBtn = "focus-inset mt-0.5 inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-bold underline-offset-4 hover:underline";

function BookingRow({ booking: b, resource, zone, onCustomer, onCancel, canMark = false, now = null }: {
  booking: BookingView; resource: ResourceSummary; zone: string;
  onCustomer?: ((id: string) => void) | undefined; onCancel?: ((id: string) => void) | undefined;
  canMark?: boolean; now?: number | null;
}) {
  const customer = bookingCustomerName(b), time = formatTime(b.startsAt, zone);
  return (
    <li className="card flex items-center gap-4 p-4" data-source={b.source ?? "owner"}>
      <div className="w-20 shrink-0">
        <p className="tabular text-sm font-bold text-fg">{time}</p>
        <p className={`tabular ${META_CLS}`}>to {formatTime(b.endsAt, zone)}</p>
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-3 border-l-2 border-primary pl-3">
        <Avatar name={customer} size="sm" />
        <div className="min-w-0 flex-1">
          <div className={FLEX_WRAP}>
            <p className="truncate text-body font-semibold text-fg">{bookingTitle(b, resource).text}</p>
            {fromWebsite(b) ? (
              <Badge tone="accent" data-testid="website-badge">
                <Globe aria-hidden />Website{b.customer?.status === "possible_match" ? " · to review" : ""}
              </Badge>
            ) : null}
            <OutcomeBadge booking={b} />
          </div>
          <p className={`truncate ${MUTED_CLS}`}>{customer ?? "No customer linked"}</p>
          {canMark && now !== null && canMarkOutcome(b, now) ? <BookingOutcomeControl booking={b} zone={zone} /> : null}
          <div className="flex flex-wrap items-center gap-x-4">
            {!fromWebsite(b) && onCustomer ? (
              <button type="button" aria-label={`${b.customer ? "Change customer" : "Link a customer"} for ${time}`}
                onClick={() => onCustomer(b.id)} className={`-ml-1 text-accent-ink ${linkBtn}`}>
                {b.customer ? "Change customer" : "Link a customer"}
              </button>
            ) : null}
            {onCancel && Date.parse(b.endsAt) > Date.now() ? (
              <button type="button" aria-label={`Cancel booking at ${time}`} onClick={() => onCancel(b.id)}
                className={`text-danger ${linkBtn}`}>Cancel booking</button>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

function DayView({ resource, dateKey, today, onPickSlot }: {
  resource: ResourceSummary; dateKey: string; today: string; onPickSlot: (startsAt: string) => void;
}) {
  const zone = resource.timeZone, range = useMemo(() => dayRange(dateKey, 1, zone), [dateKey, zone]);
  const bookings = useBookings({ resourceId: resource.id, ...range }), slots = useSlots({ resourceId: resource.id, ...range, zone });
  const canCancel = useCan("calendar"), canLink = canCancel && useCan("customers");
  const now = useSyncExternalStore(subscribeMinute, currentMinute, () => null);
  const [customerFor, setCustomerFor] = useState<{ id: string; open: boolean } | null>(null);
  const [cancelFor, setCancelFor] = useState<{ id: string; open: boolean } | null>(null);
  const customerBooking = bookings.data?.items.find((i) => i.id === customerFor?.id) ?? null;
  const cancelBooking = bookings.data?.items.find((i) => i.id === cancelFor?.id) ?? null;

  if (waitingOffline(bookings) || waitingOffline(slots)) return <OfflineNote />;
  if (bookings.isPending || slots.isPending) return <LoadingRows rows={4} label="Loading day" />;
  if (bookings.isError) return <ErrorNote error={bookings.error} retry={() => bookings.refetch()} />;
  const open = slots.data?.slots ?? [], past = dateKey < today;
  return (
    <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-4">
      <section aria-labelledby="day-booked" aria-busy={bookings.isFetching} className="tray">
        <h2 id="day-booked" tabIndex={-1} className="px-3 pt-2 pb-2.5 text-base font-bold outline-none lg:px-4">Booked</h2>
        <IncompleteNote list={bookings.data} />
        {bookings.data.items.length === 0 ? (
          <EmptyState title={past ? "Nothing was booked" : "Nothing booked yet"}>
            {!past && open.length > 0 ? "Pick an open time to book one." : null}
          </EmptyState>
        ) : (
          <ul className="grid gap-1.5 lg:gap-2">{bookings.data.items.map((b) => (
            <BookingRow key={b.id} booking={b} resource={resource} zone={zone} canMark={canCancel} now={now}
              {...(canLink ? { onCustomer: (id: string) => setCustomerFor({ id, open: true }) } : {})}
              {...(canCancel ? { onCancel: (id: string) => setCancelFor({ id, open: true }) } : {})} />
          ))}</ul>
        )}
      </section>
      <section aria-labelledby="day-open" className="tray">
        <h2 id="day-open" className="px-3 pt-2 pb-2.5 text-base font-bold lg:px-4">Open times</h2>
        {slots.isError ? <SlotsError error={slots.error} retry={() => slots.refetch()} />
          : open.length === 0 ? <p className={`card p-4 ${MUTED_CLS}`}>No open times this day.</p>
          : <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 lg:grid-cols-3 lg:gap-2">{open.map((s) => (
              <button key={s.startsAt} type="button" onClick={() => onPickSlot(s.startsAt)}
                aria-label={`Book ${formatTime(s.startsAt, zone)}`}
                className="press tabular min-h-11 rounded-pill bg-surface text-sm font-bold text-fg shadow-card
                  transition-quick hover:bg-accent-tint hover:text-accent-ink">{formatTime(s.startsAt, zone)}</button>
            ))}</div>}
      </section>
      {canLink && customerBooking ? (
        <BookingCustomerDialog booking={customerBooking} zone={zone} open={customerFor?.open ?? false}
          onOpenChange={(o) => setCustomerFor((s) => s && { ...s, open: o })} />
      ) : null}
      {canCancel && cancelBooking ? (
        <BookingCancelDialog booking={cancelBooking} zone={zone} open={cancelFor?.open ?? false}
          onOpenChange={(o) => setCancelFor((s) => s && { ...s, open: o })} />
      ) : null}
    </div>
  );
}

export function WeekView({ resource, weekStart, today, onOpenDay }: {
  resource: ResourceSummary; weekStart: string; today: string; onOpenDay: (dateKey: string) => void;
}) {
  const zone = resource.timeZone, days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);
  const range = useMemo(() => dayRange(weekStart, 7, zone), [weekStart, zone]);
  const bookings = useBookings({ resourceId: resource.id, ...range }), slots = useSlots({ resourceId: resource.id, ...range, zone });
  const dayStatus = (day: string, booked: number) => booked > 0 ? `${booked} booked`
    : day < today || !slots.data ? "No bookings"
    : slots.data.slots.some((s) => zonedDateKey(s.startsAt, zone) === day) ? "Open" : "No open times";

  return (
    <QueryBody query={bookings} rows={5} label="Loading week" offline>{(data) => (
      <>
        <IncompleteNote list={data} />
        <ol className="tray grid grid-cols-1 gap-1.5 lg:grid-cols-7 lg:gap-2" aria-busy={bookings.isFetching}>
          {days.map((day) => {
            const items = data.items.filter((b) => zonedDateKey(b.startsAt, zone) === day);
            const [weekday, rest] = formatDateKey(day).split(", "), status = dayStatus(day, items.length);
            return (
              <li key={day} className={cn("rounded-lg bg-surface p-3 lg:min-h-48",
                day === today ? "shadow-[0_0_0_2px_var(--accent),var(--elev-card)]" : "shadow-card")}>
                <button type="button" onClick={() => onOpenDay(day)}
                  className="-m-1 flex min-h-11 w-[calc(100%+8px)] items-baseline justify-between rounded-md p-1 text-left hover:bg-inset">
                  <span className="text-sm font-bold text-fg">{weekday} <span className="font-normal text-muted">{rest}</span></span>
                  <span className={META_CLS} data-day-status={status}>{status}</span>
                </button>
                {items.length > 0 ? <ul className="mt-2 space-y-1.5">{items.map((b) => (
                  <li key={b.id} className="rounded-[10px] bg-accent-tint px-2 py-1.5 text-xs" data-source={b.source ?? "owner"}>
                    <span className="tabular font-bold text-accent-ink">{formatTime(b.startsAt, zone)}</span>{" "}
                    <span className="text-fg-2">{bookingCustomerName(b) ?? bookingTitle(b, resource).text}</span>
                    {b.outcome ? (
                      <span className="ml-1 font-bold text-meta" data-testid="week-outcome">· {outcomeLabel(b.outcome)}</span>
                    ) : null}
                    {fromWebsite(b) ? (
                      <span className="ml-1 inline-flex align-middle text-accent" title="Booked on your website">
                        <Globe size={14} aria-label="Website" />
                      </span>
                    ) : null}
                  </li>
                ))}</ul> : null}
              </li>
            );
          })}
        </ol>
      </>
    )}</QueryBody>
  );
}

export const openingView = (today: { items: readonly unknown[] } | undefined, failed: boolean): View | null =>
  today ? (today.items.length === 0 ? "week" : "day") : failed ? "day" : null;

export function CalendarView() {
  const resources = useResources();
  if (waitingOffline(resources) || resources.isPending || resources.isError || resources.data.length === 0) {
    return (
      <>
        <PageHeader title="Calendar" />
        <QueryBody query={resources} rows={4} offline>
          {() => <EmptyState title="No calendars yet">Add a bookable calendar to start taking appointments.</EmptyState>}
        </QueryBody>
      </>
    );
  }
  return <CalendarScreen resources={resources.data} />;
}

function CalendarScreen({ resources }: { resources: readonly ResourceSummary[] }) {
  const params = useSearchParams(), linkedDate = params.get("date");
  const linked = linkedDate && DATE_KEY.test(linkedDate) && !Number.isNaN(Date.parse(linkedDate)) ? linkedDate : null;
  const [resourceId, setResourceId] = useState<string | null>(params.get("calendar"));
  const [chosenView, setView] = useState<View | null>(linked ? "day" : null);
  const [dateKey, setDateKey] = useState<string | null>(linked);
  const [dialog, setDialog] = useState<{ open: boolean; slot: string | null }>({ open: false, slot: null });
  const resource = resources.find((i) => i.id === resourceId) ?? resources[0]!;
  const today = zonedDateKey(new Date(), resource.timeZone), current = dateKey ?? today;
  const todayRange = useMemo(() => dayRange(today, 1, resource.timeZone), [today, resource.timeZone]);
  const todays = useBookings({ resourceId: resource.id, ...todayRange });
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    if (chosenView !== null) return;
    const timer = setTimeout(() => setGaveUp(true), OPENING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [chosenView]);
  const autoView = openingView(todays.data, todays.isError) ?? (gaveUp ? "day" : null), view = chosenView ?? autoView;
  useEffect(() => { if (chosenView === null && autoView !== null) setView(autoView); }, [chosenView, autoView]);
  const weekStart = addDays(current, 1 - weekdayOf(current)), step = view === "week" ? 7 : 1;

  return (
    <>
      <PageHeader title="Calendar" description="Your appointments and open times."
        actions={<Button onClick={() => setDialog({ open: true, slot: null })}><Plus aria-hidden />Book appointment</Button>} />
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <Segmented label="Calendar" value={resource.id}
          options={resources.map((i) => ({ value: i.id, label: resourceLabel(i) }))} onChange={setResourceId} />
        {view ? <Segmented label="View" value={view}
          options={[{ value: "day", label: "Day" }, { value: "week", label: "Week" }]} onChange={setView} /> : null}
      </div>
      {view ? (
        <div className="mb-4 flex items-center gap-2">
          <Button variant="secondary" size="icon" aria-label={view === "week" ? "Previous week" : "Previous day"}
            onClick={() => setDateKey(addDays(current, -step))}><CaretLeft aria-hidden /></Button>
          <Button variant="secondary" size="icon" aria-label={view === "week" ? "Next week" : "Next day"}
            onClick={() => setDateKey(addDays(current, step))}><CaretRight aria-hidden /></Button>
          {current !== today ? <Button variant="secondary" onClick={() => setDateKey(today)}>Today</Button> : null}
          <h2 className="ml-2 min-w-0 flex-1 text-lg font-bold text-fg" aria-live="polite">
            {view !== "week"
              ? <><span className="sm:hidden">{formatDateKey(current)}</span>
                  <span className="hidden sm:inline">{formatDateKey(current, "long")}</span></>
              : `Week of ${formatDateKey(weekStart)}`}
          </h2>
        </div>
      ) : null}
      {view === null ? (waitingOffline(todays) ? <OfflineNote /> : <LoadingRows rows={4} label="Loading calendar" />)
        : view === "day"
          ? <DayView resource={resource} dateKey={current} today={today} onPickSlot={(slot) => setDialog({ open: true, slot })} />
          : <WeekView resource={resource} weekStart={weekStart} today={today} onOpenDay={(d) => { setDateKey(d); setView("day"); }} />}
      <BookingPageCard />
      <p className="mt-6 text-sm text-meta">
        Times show in {resource.timeZone.split("/").pop()?.replaceAll("_", " ")} time. A slot is only booked once it is saved,
        so two people can never take the same time.
      </p>
      <BookingDialog open={dialog.open} onOpenChange={(o) => setDialog((s) => ({ ...s, open: o }))} resource={resource}
        initialDate={dialog.slot ? zonedDateKey(dialog.slot, resource.timeZone) : current}
        initialSlot={dialog.slot} onOpenerGone={() => document.getElementById("day-booked")?.focus()} />
    </>
  );
}
