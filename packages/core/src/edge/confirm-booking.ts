// Booking confirmation email (BS-3): separate post-commit action so failures never fail the booking.
import {
  CONFIRMATION_SEND_ACTION, confirmationOutputSchema,
  type ActionCommand, type ActionResult, type ConfirmationKind, type ConfirmationNotice,
} from "@zs/contracts";
import { directCommand, timeBudget, withinBudget } from "./dispatch-util.js";

export type ConfirmationOutcome = ConfirmationNotice | "failed";
const CONFIRM_BUDGET_MS = 3000, CONFIRM_MARGIN_MS = 1500;
export const confirmBudget = (timeLeft: (() => number) | undefined) => timeBudget(timeLeft, CONFIRM_BUDGET_MS, CONFIRM_MARGIN_MS);
export function confirmBooking(
  run: (command: ActionCommand) => Promise<ActionResult>, tenantId: string, bookingId: string, kind: ConfirmationKind,
  budgetMs = CONFIRM_BUDGET_MS,
): Promise<ConfirmationOutcome> {
  const work = (async (): Promise<ConfirmationOutcome> => {
    try {
      const cmd = directCommand(
        tenantId, `confirm:${bookingId}`, CONFIRMATION_SEND_ACTION, "booking", bookingId, { bookingId, kind });
      return confirmationOutputSchema.parse(await run(cmd)).result.notice;
    } catch { return "failed"; }
  })();
  return withinBudget(work, budgetMs, "failed");
}
