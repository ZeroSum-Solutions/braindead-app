"use client";

import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CreateBookingRequest } from "@zs/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { CALENDAR_UNAVAILABLE, isApiError, isSlotTaken, isStaleRevision, type BookingRecord, type ResourceSummary } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { useIntentKey } from "@/lib/intent-key";
import { dropBookedTime, refreshBookingCustomer, useSlots } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { addDays, formatDateKey, formatTime, startOfZonedDay, zonedDateKey } from "@/lib/time";
import { cn, revealOnFocus } from "@/lib/utils";
import { atTime, DialogActions, Notice, SlotsError, useEnv, useIntentMutation } from "../customers/shared";
import { customerChangeMessage, CustomerPicker, type PickedCustomer } from "./booking-customer-dialog";

const CONFLICT_MESSAGE = "That time was just taken. Pick another slot.";
type Attempt = { request: CreateBookingRequest; customer: PickedCustomer | null; generation: number };
type Booked = { record: BookingRecord; customer: PickedCustomer };
const ACTIVE_PICK = "bg-accent-tint text-accent-ink shadow-[inset_0_0_0_2px_var(--accent)]";
export const firstBookableDay = (dateKey: string, today: string): string => (dateKey < today ? today : dateKey);

export function BookingDialog({ open, onOpenChange, resource, initialDate, initialSlot, onOpenerGone }: {
  open: boolean; onOpenChange: (open: boolean) => void; resource: ResourceSummary;
  initialDate: string; initialSlot?: string | null; onOpenerGone?: () => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv();
  const zone = resource.timeZone, canLink = useCan("calendar") && useCan("customers"); // BC-3: needs both.
  const firstDay = firstBookableDay(initialDate, zonedDateKey(new Date(), zone));
  const [dateKey, setDateKey] = useState(firstDay), [selected, setSelected] = useState<string | null>(initialSlot ?? null);
  const [conflict, setConflict] = useState(false), [customer, setCustomer] = useState<PickedCustomer | null>(null);
  const [booked, setBooked] = useState<Booked | null>(null);
  const opener = useRef<HTMLElement | null>(null), generation = useDialogGeneration(open, resource.id), linkIntents = useIntentKey();
  const bookedAt = (r: BookingRecord) => atTime(r.startsAt, zone);
  const unlinkedMsg = (r: BookingRecord) => `Booked ${bookedAt(r)}, but the customer was not linked. Open the booking to link them.`;

  const sendLink = async (target: Booked, afterStale: boolean) => {
    let expectedRevision = 0;
    if (afterStale) {
      const current = await api.getBooking(target.record.id);
      if (current.customer?.contactId === target.customer.id) return;
      expectedRevision = current.customerRevision;
    }
    const input = { bookingId: target.record.id, contactId: target.customer.id, expectedRevision };
    try { await api.linkBookingContact(input, { idempotencyKey: linkIntents.keyFor(input) }); linkIntents.settle(input); }
    catch (err) { linkIntents.settle(input, err); throw err; }
  };
  const link = useMutation({
    mutationFn: ({ target, afterStale }: { target: Booked; afterStale: boolean; generation: number }) => sendLink(target, afterStale),
    onSuccess: async (_r, { target, generation: tag }) => {
      await refreshBookingCustomer(qc, keys);
      const current = generation.isCurrent(tag);
      if (current || generation.isClosed()) toast(`Booked ${bookedAt(target.record)} for ${target.customer.name ?? "the customer"}.`);
      if (current) onOpenChange(false);
    },
    onError: (_e, { target, generation: tag }) => { if (!generation.isCurrent(tag)) toast(unlinkedMsg(target.record)); },
  });
  const handleOpenChange = (next: boolean) => {
    if (!next && booked && link.isError) {
      toast(`Booked ${bookedAt(booked.record)}. ${booked.customer.name ?? "The customer"} may not be linked: open the booking to check.`);
    }
    onOpenChange(next);
  };
  // Detached call avoids hijacking the active dialog's mutation observer state.
  const linkDetached = (target: Booked) => void sendLink(target, false).then(async () => {
    await refreshBookingCustomer(qc, keys);
    if (generation.isClosed()) toast(`Booked ${bookedAt(target.record)} for ${target.customer.name ?? "the customer"}.`);
  }, () => toast(unlinkedMsg(target.record)));

  const book = useIntentMutation({
    fn: ({ request }: Attempt, req) => api.createBooking(request, req), intentOf: (a) => a.request,
    onSuccess: (record, a) => {
      dropBookedTime(qc, keys.slotsAll, record); void inv(keys.bookingsAll, keys.slotsAll, keys.resultsAll);
      const current = generation.isCurrent(a.generation);
      if (a.customer) {
        const target = { record, customer: a.customer };
        if (current) { setBooked(target); link.mutate({ target, afterStale: false, generation: a.generation }); }
        else linkDetached(target);
        return;
      }
      if (current || generation.isClosed()) toast(`Booked ${bookedAt(record)}.`);
      if (current) onOpenChange(false);
    },
    onError: (err, a) => {
      if (!generation.isCurrent(a.generation) || !isSlotTaken(err)) return;
      setConflict(true); setSelected(null); void inv(keys.slotsAll, keys.bookingsAll);
    },
  });
  const { reset } = book, { reset: resetLink } = link;
  useEffect(() => {
    if (!open) return;
    setDateKey(firstDay); setSelected(initialSlot ?? null); setConflict(false); setCustomer(null); setBooked(null);
    reset(); resetLink();
  }, [open, firstDay, initialSlot, reset, resetLink]);

  const days = useMemo(() => Array.from({ length: 14 }, (_, i) => addDays(firstDay, i)), [firstDay]);
  const query = useMemo(() => ({
    resourceId: resource.id, from: startOfZonedDay(dateKey, zone).toISOString(),
    to: startOfZonedDay(addDays(dateKey, 1), zone).toISOString(), zone,
  }), [resource.id, dateKey, zone]);
  const slots = useSlots(open ? query : null);
  const otherError = book.isError && !isSlotTaken(book.error) ? book.error : null;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent title="Book an appointment" description={resource.name ?? "Calendar"} data-resource-id={resource.id}
        onOpenAutoFocus={() => {
          const el = document.activeElement;
          opener.current = el instanceof HTMLElement && el !== document.body ? el : null;
        }}
        onCloseAutoFocus={(e) => {
          const gone = opener.current !== null && !opener.current.isConnected;
          opener.current = null;
          if (gone && onOpenerGone) { e.preventDefault(); onOpenerGone(); }
        }}>
        {booked ? (
          <div className="space-y-4" data-testid="booked-panel" aria-busy={link.isPending}>
            <p role="status" className="rounded-md bg-accent-tint p-3 text-sm text-fg">
              Booked {bookedAt(booked.record)}.{link.isPending ? ` Adding ${booked.customer.name ?? "the customer"}…` : ""}
            </p>
            {link.isError ? (
              <>
                <ErrorNote error={link.error} message={isStaleRevision(link.error)
                  ? `Someone else changed this booking's customer. Link again to set it to ${booked.customer.name ?? "the customer"}.`
                  : customerChangeMessage(link.error)
                    ?? `The booking is saved, but we could not add ${booked.customer.name ?? "the customer"} to it.`} />
                <DialogActions className="pt-0">
                  <Button variant="ghost" onClick={() => handleOpenChange(false)}>Close for now</Button>
                  <Button onClick={() => link.mutate({
                    target: booked, afterStale: isStaleRevision(link.error), generation: generation.current(),
                  })}>Link again</Button>
                </DialogActions>
              </>
            ) : null}
          </div>
        ) : (
          <>
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-fg-2">Day</legend>
              <div className="-m-1 flex scroll-px-2 gap-2 overflow-x-auto p-1 sm:flex-wrap">{days.map((day) => {
                const active = day === dateKey, [weekday, rest] = formatDateKey(day).split(", ");
                return (
                  <button key={day} type="button" aria-pressed={active} onFocus={revealOnFocus}
                    onClick={() => { setDateKey(day); setSelected(null); setConflict(false); }}
                    className={cn("flex min-h-14 min-w-16 shrink-0 flex-col items-center justify-center rounded-sm px-2 text-xs",
                      "transition-quick", active ? ACTIVE_PICK
                        : "bg-surface text-fg-2 shadow-[inset_0_0_0_1px_var(--border)] hover:bg-inset")}>
                    <span className="font-medium">{weekday}</span><span className={active ? "" : "text-meta"}>{rest}</span>
                  </button>
                );
              })}</div>
            </fieldset>
            {conflict ? <Notice tone="warn-circle" role="alert" className="mt-4">{CONFLICT_MESSAGE}</Notice> : null}
            <fieldset className="mt-5">
              <legend className="mb-2 text-sm font-medium text-fg-2">Open times on {formatDateKey(dateKey, "long")}</legend>
              {slots.isPending ? <LoadingRows rows={2} label="Loading open times" />
                : slots.isError ? <SlotsError error={slots.error} retry={() => slots.refetch()} />
                : slots.data.slots.length === 0
                  ? <p className="rounded-md bg-inset p-4 text-sm text-muted">No open times this day. Try another day.</p>
                : <div className="grid grid-cols-3 gap-2 sm:grid-cols-4" data-testid="slot-list">{slots.data.slots.map((slot) => {
                    const active = selected === slot.startsAt;
                    return (
                      <button key={slot.startsAt} type="button" aria-pressed={active} data-starts-at={slot.startsAt}
                        onClick={() => { setSelected(slot.startsAt); setConflict(false); }}
                        className={cn("tabular min-h-11 rounded-sm text-sm font-medium transition-quick", active ? ACTIVE_PICK
                          : "bg-surface text-fg shadow-[inset_0_0_0_1px_var(--border)] hover:bg-accent-tint "
                            + "hover:shadow-[inset_0_0_0_1px_var(--accent)]")}>
                        {formatTime(slot.startsAt, zone)}
                      </button>
                    );
                  })}</div>}
            </fieldset>
            {canLink ? (
              <div className="mt-5">
                <CustomerPicker label="Who is it for? (optional)" selected={customer} onSelect={setCustomer}
                  onClear={() => setCustomer(null)} disabled={book.isPending}
                  hint="Add a customer to see their name on the calendar. You can also do this later." />
              </div>
            ) : null}
            {otherError ? (
              <div className="mt-4">
                <ErrorNote error={otherError} {...(isApiError(otherError, "forbidden") ? { message: CALENDAR_UNAVAILABLE } : {})} />
              </div>
            ) : null}
            <DialogActions className="mt-6 pt-0">
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
              <Button disabled={!selected || book.isPending} aria-busy={book.isPending}
                onClick={() => selected && book.mutate({
                  request: { resourceId: resource.id, startsAt: selected }, customer: canLink ? customer : null,
                  generation: generation.current(),
                })}>
                {selected ? `Book ${formatTime(selected, zone)}${customer ? ` for ${customer.name ?? "customer"}` : ""}` : "Pick a time"}
              </Button>
            </DialogActions>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
