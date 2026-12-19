import { z } from "zod";
import { actionOutSchema, emptyObjectSchema, idCmdSchema, idSchema, obj, posInt } from "./primitives.js";
import { bookingInstantSchema, bookingRecordSchema, bookingTimeZoneSchema } from "./booking.js";

/** Customer booking link (booking-self-service.md BS-1..BS-13). */
export const SELF_CANCEL_ACTION = "booking.self_cancel";
export const SELF_RESCHEDULE_ACTION = "booking.self_reschedule";
export const CONFIRMATION_SEND_ACTION = "booking.confirmation_send";
export const SELF_CANCEL_REASON = "Cancelled by the customer";
export const SELF_RESCHEDULE_REASON = "Rescheduled by the customer";

const bookingCmd = <A extends string, P extends z.ZodObject<{ bookingId: z.ZodType }>>(a: A, p: P) =>
  idCmdSchema(a, "booking", p, "bookingId");
export const selfCancelInputSchema = obj({ bookingId: idSchema });
export const selfCancelCommandSchema = bookingCmd(SELF_CANCEL_ACTION, selfCancelInputSchema);
export const selfCancelResultSchema = obj({ booking: bookingRecordSchema, changed: z.boolean() })
  .refine((v) => v.booking.status === "cancelled", "A cancellation result holds a cancelled booking");
export const selfRescheduleInputSchema = obj({ bookingId: idSchema, newBookingId: idSchema, startsAt: bookingInstantSchema });
export const selfRescheduleCommandSchema = bookingCmd(SELF_RESCHEDULE_ACTION, selfRescheduleInputSchema)
  .refine((c) => c.payload.bookingId !== c.payload.newBookingId, "The new booking needs its own ID");
export const selfRescheduleResultSchema = obj({ previousBookingId: idSchema, booking: bookingRecordSchema })
  .refine((v) => v.booking.status === "confirmed", "A reschedule result holds a confirmed booking");
export const confirmationKindSchema = z.enum(["booked", "rescheduled"]);
export const confirmationInputSchema = obj({ bookingId: idSchema, kind: confirmationKindSchema });
export const confirmationCommandSchema = bookingCmd(CONFIRMATION_SEND_ACTION, confirmationInputSchema);
export const confirmationNoticeSchema = z.enum(["queued", "no_customer", "no_email", "not_confirmed"]);
export const confirmationResultSchema = obj({ notice: confirmationNoticeSchema });

export const manageTokenSchema = z.string().regex(/^zsm1_[A-Za-z0-9_-]{70}$/);
export const manageViewSchema = obj({
  state: z.enum(["confirmed", "cancelled", "moved", "started"]), businessName: z.string(),
  serviceName: z.string().nullable(), startsAt: bookingInstantSchema, endsAt: bookingInstantSchema,
  timeZone: bookingTimeZoneSchema, slotLengthMinutes: posInt, canChange: z.boolean(),
  movedTo: obj({ startsAt: bookingInstantSchema, endsAt: bookingInstantSchema, token: manageTokenSchema }).nullable(),
});
export type ManageView = z.infer<typeof manageViewSchema>;
export const manageSlotsQuerySchema = obj({
  from: bookingInstantSchema, to: bookingInstantSchema, zone: bookingTimeZoneSchema.optional(),
}).refine((v) => v.from < v.to, "Range must have positive length")
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 31 * 86400000, "Query range must be at most 31 elapsed days");
export const manageCancelBodySchema = emptyObjectSchema;
export const manageRescheduleBodySchema = obj({ startsAt: bookingInstantSchema });
export const manageRescheduleReplySchema = obj({ view: manageViewSchema, token: manageTokenSchema });
export const selfCancelOutputSchema = actionOutSchema(selfCancelResultSchema);
export const selfRescheduleOutputSchema = actionOutSchema(selfRescheduleResultSchema);
export const confirmationOutputSchema = actionOutSchema(confirmationResultSchema);
export type ConfirmationKind = z.infer<typeof confirmationKindSchema>;
export type ConfirmationNotice = z.infer<typeof confirmationNoticeSchema>;
export type ManageRescheduleReply = z.infer<typeof manageRescheduleReplySchema>;
