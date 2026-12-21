// Booking confirmation email (BS-3): separate post-commit action so failures never fail the booking.
import {
  CONFIRMATION_SEND_ACTION, confirmationOutputSchema,
  type ActionCommand, type ActionResult, type ConfirmationKind, type ConfirmationNotice,
} from "@zs/contracts";
import { directCommand, timeBudget, withinBudget } from "./dispatch-util.js";

export type ConfirmationOutcome = ConfirmationNotice | "failed";
const CONFIRM_BUDGET_MS = 3000, CONFIRM_MARGIN_MS = 1500;
export const confirmBudget = (timeLeft: (() => number) | undefined) => timeBudget(timeLeft, CONFIRM_BUDGET_MS, CONFIRM_MARGIN_MS);
export const confirmBooking = (
  run: (command: ActionCommand) => Promise<ActionResult>, tenantId: string, bookingId: string, kind: ConfirmationKind,
  budgetMs = CONFIRM_BUDGET_MS,
): Promise<ConfirmationOutcome> => withinBudget((async (): Promise<ConfirmationOutcome> => {
  try {
    return confirmationOutputSchema.parse(await run(directCommand(
      tenantId, `confirm:${bookingId}`, CONFIRMATION_SEND_ACTION, "booking", bookingId, { bookingId, kind }))).result.notice;
  } catch { return "failed"; }
})(), budgetMs, "failed");
