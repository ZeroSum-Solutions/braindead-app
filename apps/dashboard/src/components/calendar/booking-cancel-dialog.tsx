"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Label } from "@/components/ui/input";
import { ErrorNote } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { bookingCustomerName, isApiError, type BookingView, type CancelBookingResult } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { refreshBookingCustomer } from "@/lib/queries";
import { atTime, DialogActions, isConflict, MUTED_CLS, TextField, useEnv, useIntentMutation, useResetOnOpen } from "../customers/shared";

const REASON_MAX = 500;
const CANCEL_MSG: Record<string, (at: string, who: string) => string> = {
  queued: (at, who) => `Cancelled ${at}. An email to ${who} is queued.`, off: (at) => `Cancelled ${at}. No email was sent.`,
  no_email: (at, who) => `Cancelled ${at}. ${who} has no email on file, so nothing was sent.`,
  already_cancelled: (at) => `${at} was already cancelled.`,
};
export const cancelBookingMessage = (error: unknown): string | undefined =>
  isConflict(error, "booking_over") ? "This appointment is already over, so it cannot be cancelled."
    : isApiError(error, "not_found") ? "That booking is no longer on file." : undefined;
export const cancelledToast = (at: string, name: string | null, notice: CancelBookingResult["customerNotice"]) =>
  CANCEL_MSG[notice]?.(at, name ?? "The customer") ?? `Cancelled ${at}.`;

/** Cancel one booking: free its time and optionally email the customer (B-29..B-35). */
export function BookingCancelDialog({ booking, zone, open, onOpenChange }: {
  booking: BookingView; zone: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const { api, qc, keys, toast, inv } = useEnv(), generation = useDialogGeneration(open, booking.id);
  const [reason, setReason] = useState(""), [notify, setNotify] = useState(true);
  const notifyId = useId(), reasonId = useId(), name = bookingCustomerName(booking), at = atTime(booking.startsAt, zone);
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
  const trimmed = reason.trim(), tooLong = [...trimmed].length > REASON_MAX;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Cancel this booking?" description={`${at}${name ? ` · ${name}` : ""}`} footer={
        <DialogActions className="pt-0">
          <Button variant="ghost" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>Keep booking</Button>
          <Button variant="danger" disabled={cancel.isPending || tooLong} aria-busy={cancel.isPending}
            onClick={() => cancel.mutate({ bookingId: booking.id, reason: trimmed || null, notify, generation: generation.current() })}>
            Cancel booking</Button></DialogActions>}>
        <div className="space-y-4" aria-busy={cancel.isPending}>
          <p className={MUTED_CLS}>The time opens up again for new bookings.</p>
          {booking.customer?.contactId != null ? (
            <div className="flex items-center justify-between gap-3 rounded-md bg-inset px-3 py-1">
              <Label id={notifyId} className="mb-0">Email {name ?? "the customer"} that it is cancelled</Label>
              <Switch checked={notify} onCheckedChange={setNotify} aria-labelledby={notifyId} disabled={cancel.isPending} /></div>
          ) : <p className={`rounded-md bg-inset px-3 py-2 ${MUTED_CLS}`}>
            No customer is linked to this booking, so no email will be sent.</p>}
          <TextField id={reasonId} label="Reason (your team sees it, the customer does not)" value={reason}
            maxLength={REASON_MAX * 2 + 100} invalid={tooLong} disabled={cancel.isPending} placeholder="Optional"
            onChange={(e) => setReason(e.target.value)}
            hint={tooLong ? <p role="alert" className="mt-1 text-sm text-danger">Keep it to {REASON_MAX} characters.</p> : undefined} />
          {cancel.isError ? <ErrorNote error={cancel.error} message={cancelBookingMessage(cancel.error)} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
