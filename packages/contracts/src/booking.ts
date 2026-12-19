import { z } from "zod";
import {
  actionOutSchema, idCmdSchema, idSchema, intRange, obj, supportedInstantSchema, trimmedPgText, unique,
  type ActionCommand, type ActionError, type ActionResult,
} from "./primitives.js";

/** F1 frozen booking boundary (booking.md B-3..B-41). */
export const bookingInstantSchema = supportedInstantSchema;
export const bookingTimeZoneSchema = z.string().min(1).refine((zone) => {
  if (zone !== "UTC" && !zone.includes("/")) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}, "Expected an IANA time zone, or UTC");
const minutesSchema = intRange(0, 1440);
export const localAvailabilityWindowSchema = obj({ startMinute: intRange(0, 1439), endMinute: intRange(1, 1440) })
  .refine((v) => v.startMinute < v.endMinute, "Window must have positive length");
export const weeklyAvailabilityRuleSchema = obj({ weekday: intRange(1, 7), windows: z.array(localAvailabilityWindowSchema) });
export type WeeklyAvailabilityRule = z.infer<typeof weeklyAvailabilityRuleSchema>;
export const availabilityOverrideSchema = obj({ date: z.iso.date(), windows: z.array(localAvailabilityWindowSchema) });
export const bookingResourceSchema = obj({
  tenantId: idSchema, id: idSchema, timeZone: bookingTimeZoneSchema,
  weekly: z.array(weeklyAvailabilityRuleSchema), overrides: z.array(availabilityOverrideSchema),
  slotLengthMinutes: intRange(1, 1440), slotStepMinutes: intRange(1, 1440),
  bufferBeforeMinutes: minutesSchema, bufferAfterMinutes: minutesSchema,
  minimumNoticeMinutes: intRange(0, 525600), bookingHorizonMinutes: intRange(0, 525600),
}).refine((v) => unique(v.weekly.map((r) => r.weekday)), "Each weekday may appear once")
  .refine((v) => unique(v.overrides.map((r) => r.date)), "Each override date may appear once");
export type BookingResource = z.infer<typeof bookingResourceSchema>;
export const bookingIntervalSchema = obj({ startsAt: bookingInstantSchema, endsAt: bookingInstantSchema })
  .refine((v) => v.startsAt < v.endsAt, "Interval must have positive length");
export const bookingBusyIntervalSchema = z.discriminatedUnion("kind", [
  bookingIntervalSchema.safeExtend({
    kind: z.literal("booking"), tenantId: idSchema, resourceId: idSchema,
    bufferBeforeMinutes: minutesSchema, bufferAfterMinutes: minutesSchema,
  }),
  bookingIntervalSchema.safeExtend({ kind: z.literal("external"), tenantId: idSchema, resourceId: idSchema }),
]);
export type BookingBusyInterval = z.infer<typeof bookingBusyIntervalSchema>;
export const getAvailableSlotsInputSchema = obj({
  resource: bookingResourceSchema, range: bookingIntervalSchema, busy: z.array(bookingBusyIntervalSchema),
}).refine((v) => Date.parse(v.range.endsAt) - Date.parse(v.range.startsAt) <= 31 * 86400000,
  "Query range must be at most 31 elapsed days")
  .refine((v) => v.busy.every((b) => b.tenantId === v.resource.tenantId && b.resourceId === v.resource.id),
    "Busy intervals must belong to the input resource and tenant");
export type GetAvailableSlotsInput = z.infer<typeof getAvailableSlotsInputSchema>;
export const getAvailableSlotsOutputSchema = obj({
  resourceId: idSchema, timeZone: bookingTimeZoneSchema, slots: z.array(bookingIntervalSchema),
});
export type GetAvailableSlotsOutput = z.infer<typeof getAvailableSlotsOutputSchema>;

export const createBookingInputSchema = obj({ bookingId: idSchema, resourceId: idSchema, startsAt: bookingInstantSchema });
export const createBookingCommandSchema = idCmdSchema("booking.create", "booking", createBookingInputSchema, "bookingId");
export type CreateBookingCommand = z.infer<typeof createBookingCommandSchema>;
export const bookingRecordSchema = obj({
  id: idSchema, tenantId: idSchema, resourceId: idSchema,
  startsAt: bookingInstantSchema, endsAt: bookingInstantSchema,
  occupiedStartsAt: bookingInstantSchema, occupiedEndsAt: bookingInstantSchema,
  bufferBeforeMinutes: minutesSchema, bufferAfterMinutes: minutesSchema,
  status: z.enum(["confirmed", "cancelled"]), createdAt: bookingInstantSchema,
}).refine((v) => v.startsAt < v.endsAt
  && Date.parse(v.occupiedStartsAt) === Date.parse(v.startsAt) - v.bufferBeforeMinutes * 60000
  && Date.parse(v.occupiedEndsAt) === Date.parse(v.endsAt) + v.bufferAfterMinutes * 60000,
"Occupied interval must include exactly the saved buffers");
export type BookingRecord = z.infer<typeof bookingRecordSchema>;
export const createBookingOutputSchema = actionOutSchema(bookingRecordSchema);
export type CreateBookingOutput = z.infer<typeof createBookingOutputSchema>;

export const bookingCancelReasonSchema = trimmedPgText(1, 500, "Invalid Postgres text")
  .refine((v) => !/[\r\n\u0085\u2028\u2029]/u.test(v), "The reason must be one line");
export const cancelBookingRequestSchema = obj({ reason: bookingCancelReasonSchema.nullish(), notifyCustomer: z.boolean().optional() });
export const cancelBookingInputSchema = obj({
  bookingId: idSchema, reason: bookingCancelReasonSchema.nullable(), notifyCustomer: z.boolean(),
});
export const CANCEL_BOOKING_ACTION = "booking.cancel";
export const cancelBookingCommandSchema = idCmdSchema(CANCEL_BOOKING_ACTION, "booking", cancelBookingInputSchema, "bookingId");
export const cancelNoticeSchema = z.enum(["queued", "off", "no_customer", "no_email", "already_cancelled"]);
export const cancelBookingResultSchema = obj({
  booking: bookingRecordSchema, cancelledAt: bookingInstantSchema, reason: z.string().nullable(), customerNotice: cancelNoticeSchema,
}).refine((v) => v.booking.status === "cancelled", "A cancellation result holds a cancelled booking");
export const cancelBookingOutputSchema = actionOutSchema(cancelBookingResultSchema);

export const bookingOutcomeSchema = z.enum(["completed", "no_show"]);
export type BookingOutcome = z.infer<typeof bookingOutcomeSchema>;
export const setBookingOutcomeRequestSchema = obj({ outcome: bookingOutcomeSchema });
export const setBookingOutcomeInputSchema = obj({ bookingId: idSchema, outcome: bookingOutcomeSchema });
export const SET_BOOKING_OUTCOME_ACTION = "booking.outcome.set";
export const setBookingOutcomeCommandSchema = idCmdSchema(
  SET_BOOKING_OUTCOME_ACTION, "booking", setBookingOutcomeInputSchema, "bookingId");
export const setBookingOutcomeResultSchema = obj({
  booking: bookingRecordSchema, outcome: bookingOutcomeSchema, outcomeAt: bookingInstantSchema, changed: z.boolean(),
}).refine((v) => v.booking.status === "confirmed", "A marked booking is confirmed");
export const setBookingOutcomeOutputSchema = actionOutSchema(setBookingOutcomeResultSchema);

export const getAvailableSlotsErrorCodeSchema = z.enum(["ValidationFailed", "NotImplemented"]);
export type GetAvailableSlotsErrorCode = z.infer<typeof getAvailableSlotsErrorCodeSchema>;
export type GetAvailableSlotsError = ActionError<GetAvailableSlotsErrorCode>;
export const createBookingErrorCodeSchema = z.enum([
  "ValidationFailed", "TenantDenied", "BindingMismatch", "IdempotencyConflict", "Conflict", "NotImplemented",
]);
export type CreateBookingErrorCode = z.infer<typeof createBookingErrorCodeSchema>;
export type CreateBookingError = ActionError<CreateBookingErrorCode>;
export interface BookingSlotDependencies { readonly clock: { now(): Date } }
export interface BookingWriteContext { readonly dispatch: (command: ActionCommand) => Promise<ActionResult> }
export type GetAvailableSlots = (input: GetAvailableSlotsInput, deps: BookingSlotDependencies) => GetAvailableSlotsOutput;
export type CreateBooking = (command: CreateBookingCommand, ctx: BookingWriteContext) => Promise<CreateBookingOutput>;
export type AvailabilityOverride = z.infer<typeof availabilityOverrideSchema>;
export type CancelBookingResult = z.infer<typeof cancelBookingResultSchema>;
export type CancelNotice = z.infer<typeof cancelNoticeSchema>;
export type LocalAvailabilityWindow = z.infer<typeof localAvailabilityWindowSchema>;
export type SetBookingOutcomeResult = z.infer<typeof setBookingOutcomeResultSchema>;
