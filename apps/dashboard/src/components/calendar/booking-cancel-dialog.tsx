"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input, Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { bookingCustomerName, isApiError, type BookingView, type CancelBookingResult } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { refreshBookingCustomer } from "@/lib/queries";
import { atTime, DialogActions, isConflict, MUTED_CLS, useEnv, useIntentMutation, useResetOnOpen } from "../customers/shared";

const REASON_MAX = 500;

export function cancelBookingMessage(error: unknown): string | undefined {
  if (isConflict(error, "booking_over")) return "This appointment is already over, so it cannot be cancelled.";
  return isApiError(error, "not_found") ? "That booking is no longer on file." : undefined;
}

export function cancelledToast(at: string, name: string | null, notice: CancelBookingResult["customerNotice"]): string {
  const who = name ?? "The customer";
  switch (notice) {
    case "queued": return `Cancelled ${at}. An email to ${who} is queued.`;
    case "off": return `Cancelled ${at}. No email was sent.`;
    case "no_email": return `Cancelled ${at}. ${who} has no email on file, so nothing was sent.`;
    case "already_cancelled": return `${at} was already cancelled.`;
    default: return `Cancelled ${at}.`;
  }
}

/** Cancel one booking: free its time and optionally email the customer (B-29..B-35). */
export function BookingCancelDialog({ booking, zone, open, onOpenChange }: {
  booking: BookingView; zone: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv();
  const generation = useDialogGeneration(open, booking.id);
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const notifyId = useId();
  const reasonId = useId();
  const name = bookingCustomerName(booking);
  const at = atTime(booking.startsAt, zone);

  const cancel = useIntentMutation({
    fn: (a: { bookingId: string; reason: string | null; notify: boolean; generation: number }, req) =>
      api.cancelBooking({ bookingId: a.bookingId, reason: a.reason, notifyCustomer: a.notify }, req),
    intentOf: (a) => ({ bookingId: a.bookingId, reason: a.reason, notifyCustomer: a.notify }),
    onSuccess: async (result, attempt) => {
      await Promise.all([refreshBookingCustomer(qc, keys), inv(keys.slotsAll, keys.intakeAll, keys.inboxAll)]);
      if (generation.isCurrent(attempt.generation) || generation.isClosed()) toast(cancelledToast(at, name, result.customerNotice));
      if (generation.isCurrent(attempt.generation)) onOpenChange(false);
    },
    onError: (err, attempt) => {
      if (generation.isCurrent(attempt.generation) && cancelBookingMessage(err)) void refreshBookingCustomer(qc, keys);
    },
  });
  useResetOnOpen(open, () => { setReason(""); setNotify(true); cancel.reset(); });

  const trimmed = reason.trim();
  const tooLong = [...trimmed].length > REASON_MAX;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Cancel this booking?" description={`${at}${name ? ` · ${name}` : ""}`} footer={
        <DialogActions className="pt-0">
          <Button variant="ghost" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>Keep booking</Button>
          <Button variant="danger" disabled={cancel.isPending || tooLong} aria-busy={cancel.isPending}
            onClick={() => cancel.mutate({ bookingId: booking.id, reason: trimmed || null, notify, generation: generation.current() })}>
            Cancel booking
          </Button>
        </DialogActions>
      }>
        <div className="space-y-4" aria-busy={cancel.isPending}>
          <p className={MUTED_CLS}>The time opens up again for new bookings.</p>
          {booking.customer?.contactId != null ? (
            <div className="flex items-center justify-between gap-3 rounded-md bg-inset px-3 py-1">
              <Label id={notifyId} className="mb-0">Email {name ?? "the customer"} that it is cancelled</Label>
              <Switch checked={notify} onCheckedChange={setNotify} aria-labelledby={notifyId} disabled={cancel.isPending} />
            </div>
          ) : (
            <p className={`rounded-md bg-inset px-3 py-2 ${MUTED_CLS}`}>No customer is linked to this booking, so no email will be sent.</p>
          )}
          <div>
            <Label htmlFor={reasonId}>Reason (your team sees it, the customer does not)</Label>
            <Input id={reasonId} value={reason} maxLength={REASON_MAX * 2 + 100} aria-invalid={tooLong || undefined}
              disabled={cancel.isPending} onChange={(e) => setReason(e.target.value)} placeholder="Optional" />
            {tooLong ? <p role="alert" className="mt-1 text-sm text-danger">Keep it to {REASON_MAX} characters.</p> : null}
          </div>
          {cancel.isError ? <ErrorNote error={cancel.error} message={cancelBookingMessage(cancel.error)} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
