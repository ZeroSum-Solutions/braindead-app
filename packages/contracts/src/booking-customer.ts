import { z } from "zod";
import { actionOutSchema, idCmdSchema, idSchema, obj, revInt } from "./primitives.js";
import { bookingInstantSchema } from "./booking.js";
import { bookingSummarySchema } from "./intake.js";

export const BOOKING_CONTACT_TARGET = "booking";
/** BC-3: 0 when never linked; bumps on every change. */
export const bookingContactRevisionSchema = revInt(0);
export const linkBookingContactInputSchema = obj({
  bookingId: idSchema, contactId: idSchema, expectedRevision: bookingContactRevisionSchema,
});
export const unlinkBookingContactInputSchema = obj({ bookingId: idSchema, expectedRevision: bookingContactRevisionSchema });
export const linkBookingContactRequestSchema = linkBookingContactInputSchema.omit({ bookingId: true });
export const unlinkBookingContactRequestSchema = unlinkBookingContactInputSchema.omit({ bookingId: true });
export const linkBookingContactCommandSchema = idCmdSchema(
  "booking.contact.link", BOOKING_CONTACT_TARGET, linkBookingContactInputSchema, "bookingId");
export const unlinkBookingContactCommandSchema = idCmdSchema(
  "booking.contact.unlink", BOOKING_CONTACT_TARGET, unlinkBookingContactInputSchema, "bookingId");
export const bookingCustomerSchema = obj({ contactId: idSchema, name: z.string().nullable(), status: z.literal("linked") });
export const bookingContactResultSchema = obj({ bookingId: idSchema, customer: bookingCustomerSchema.nullable(), revision: revInt(1) });
export const bookingContactOutputSchema = actionOutSchema(bookingContactResultSchema);
/** BC-6, BC-9: detail adds customerRevision and optional cancel/outcome fields. */
export const bookingDetailSchema = bookingSummarySchema.extend({
  customerRevision: bookingContactRevisionSchema, cancelledAt: bookingInstantSchema.optional(),
  cancellationReason: z.string().nullable().optional(), outcomeAt: bookingInstantSchema.optional(),
});
export type BookingDetail = z.infer<typeof bookingDetailSchema>;
export type BookingContactResult = z.infer<typeof bookingContactResultSchema>;
