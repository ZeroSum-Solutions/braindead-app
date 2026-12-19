"use client";

import { X } from "@phosphor-icons/react";
import Link from "next/link";
import { useId, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ErrorNote } from "@/components/ui/states";
import { isApiError, isStaleRevision, type BookingView } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { refreshBookingCustomer, useBooking, useContacts, useDebouncedValue } from "@/lib/queries";
import {
  atTime, ContactSummary, isConflict, MUTED_CLS, QueryBody, SearchInput, useEnv, useIntentMutation, useResetOnOpen,
} from "../customers/shared";

export interface PickedCustomer { id: string; name: string | null }
const SHOWN = 6;

export function customerChangeMessage(error: unknown): string | undefined {
  if (isStaleRevision(error)) return "This booking's customer changed since you opened it. The latest is shown. Try again.";
  if (isConflict(error, "intake_booking")) return "A website booking takes its customer from the website request.";
  return isApiError(error, "not_found") ? "That booking or customer is no longer on file." : undefined;
}
type Change =
  | { kind: "link"; customer: PickedCustomer; expectedRevision: number }
  | { kind: "unlink"; name: string | null; expectedRevision: number };

/** Search customers and pick one (BC-8). */
export function CustomerPicker({ label, selected, onSelect, onClear, disabled = false, hint, browse = false }: {
  label: string; selected: PickedCustomer | null; onSelect: (c: PickedCustomer) => void;
  onClear?: (() => void) | undefined; disabled?: boolean; hint?: string; browse?: boolean;
}) {
  const inputId = useId(), hintId = `${inputId}-hint`, [search, setSearch] = useState("");
  const settled = useDebouncedValue(search.trim(), 250), contacts = useContacts(settled);

  if (selected) {
    const name = selected.name ?? "Unnamed customer";
    return (
      <div>
        <p className="mb-1.5 text-sm font-semibold text-fg-2">{label}</p>
        <div className="flex min-h-11 items-center gap-3 rounded-md bg-accent-tint px-3 py-1.5" data-testid="picked-customer">
          <Avatar name={selected.name} size="sm" />
          <span className="min-w-0 flex-1 truncate text-body font-semibold text-fg">{name}</span>
          {onClear ? (
            <button type="button" disabled={disabled} onClick={onClear} aria-label={`Clear ${name}`}
              className="focus-inset -mr-2 inline-flex size-11 items-center justify-center rounded-pill text-muted
                transition-quick hover:bg-inset hover:text-fg disabled:opacity-50"><X size={18} aria-hidden /></button>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div>
      <label htmlFor={inputId} className="mb-1.5 block text-sm font-semibold text-fg-2">{label}</label>
      <SearchInput id={inputId} value={search} onChange={setSearch} disabled={disabled} autoComplete="off"
        {...(hint ? { describedBy: hintId } : {})} />
      {hint ? <p id={hintId} className="mt-1.5 text-xs text-meta">{hint}</p> : null}
      {browse || settled !== "" ? (
        <div className="mt-2" aria-busy={contacts.isFetching}>
          <QueryBody query={contacts} label="Loading customers">{(data) => {
            const items = data.pages.flatMap((p) => p.items).slice(0, SHOWN);
            if (items.length === 0) {
              return (
                <p className={`rounded-md bg-inset p-3 ${MUTED_CLS}`}>
                  {settled ? "No customers match. Check the spelling." : "No customers yet."}
                </p>
              );
            }
            return (
              <ul aria-label="Matching customers"
                className="divide-y divide-border-soft overflow-hidden rounded-md shadow-[inset_0_0_0_1px_var(--border)]">
                {items.map((c) => (
                  <li key={c.id}>
                    <button type="button" disabled={disabled} onClick={() => onSelect({ id: c.id, name: c.displayName })}
                      className="focus-inset flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left
                        transition-quick hover:bg-inset disabled:opacity-50">
                      <ContactSummary contact={c} size="sm" />
                    </button>
                  </li>
                ))}
              </ul>
            );
          }}</QueryBody>
        </div>
      ) : null}
    </div>
  );
}

/** Link, change or remove the customer on an owner-made booking (BC-8, BC-9). */
export function BookingCustomerDialog({ booking, zone, open, onOpenChange }: {
  booking: BookingView; zone: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv(), detail = useBooking(open ? booking.id : null);
  const [changing, setChanging] = useState(false), generation = useDialogGeneration(open, booking.id);
  const at = atTime(booking.startsAt, zone);

  const change = useIntentMutation({
    fn: ({ change: c }: { change: Change; generation: number }, req) => c.kind === "link"
      ? api.linkBookingContact({ bookingId: booking.id, contactId: c.customer.id, expectedRevision: c.expectedRevision }, req)
      : api.unlinkBookingContact({ bookingId: booking.id, expectedRevision: c.expectedRevision }, req),
    intentOf: (a) => ({ bookingId: booking.id, ...a.change }),
    onSuccess: async (result, attempt) => {
      await refreshBookingCustomer(qc, keys);
      const name = result.customer?.name ?? (attempt.change.kind === "unlink" ? attempt.change.name : null) ?? "the customer";
      if (generation.isCurrent(attempt.generation) || generation.isClosed()) {
        toast(attempt.change.kind === "link" ? `${at} is now booked for ${name}.` : `Removed ${name} from the booking on ${at}.`);
      }
      if (generation.isCurrent(attempt.generation)) onOpenChange(false);
    },
    onError: (err, attempt) => {
      if (!generation.isCurrent(attempt.generation) || !isStaleRevision(err)) return;
      setChanging(false); void inv(keys.booking(booking.id)); void refreshBookingCustomer(qc, keys);
    },
  });
  useResetOnOpen(open, () => { setChanging(false); change.reset(); });
  const run = (next: Change) => change.mutate({ change: next, generation: generation.current() });
  const busy = change.isPending || detail.isFetching;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Customer for this booking" description={at}
        footer={<div className="flex justify-end"><Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button></div>}>
        <QueryBody query={detail} label="Loading customer">{(data) => {
          const customer = data.customer ?? null, revision = data.customerRevision ?? 0;
          return (
            <div className="space-y-4" aria-busy={busy}>
              {customer && !changing ? (
                <>
                  <div className="flex min-h-14 items-center gap-3 rounded-md bg-accent-tint px-3 py-2" data-testid="booking-customer">
                    <Avatar name={customer.name} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body font-bold text-fg">{customer.name ?? "Unnamed customer"}</p>
                      {customer.contactId ? (
                        <Link href={`/customers/${customer.contactId}`}
                          className="text-sm font-medium text-accent-ink underline-offset-4 hover:underline">View customer</Link>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button variant="secondary" disabled={busy} onClick={() => { setChanging(true); change.reset(); }}>Change</Button>
                    <Button variant="danger-outline" disabled={busy} aria-busy={change.isPending}
                      onClick={() => run({ kind: "unlink", name: customer.name, expectedRevision: revision })}>Remove</Button>
                  </div>
                </>
              ) : (
                <>
                  <p className={MUTED_CLS}>
                    {customer ? "Pick the right customer. The booking moves to them."
                      : "No customer linked. Pick one to link them to this booking."}
                  </p>
                  <CustomerPicker browse label={customer ? "Choose another customer" : "Who is it for?"} selected={null}
                    disabled={busy} onSelect={(picked) => run({ kind: "link", customer: picked, expectedRevision: revision })} />
                  {customer ? (
                    <Button variant="ghost" disabled={busy} onClick={() => { setChanging(false); change.reset(); }}>
                      Keep {customer.name ?? "the current customer"}
                    </Button>
                  ) : null}
                </>
              )}
              {change.isError ? <ErrorNote error={change.error} message={customerChangeMessage(change.error)} /> : null}
            </div>
          );
        }}</QueryBody>
      </DialogContent>
    </Dialog>
  );
}
