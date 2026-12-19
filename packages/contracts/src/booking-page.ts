import { z } from "zod";
import { actionOutSchema, cpText, idCmdSchema, idSchema, obj } from "./primitives.js";

export const BOOKING_PAGE_UPDATE_ACTION = "booking.page.update";
export const bookingPageTitleSchema = cpText(200);
export const bookingPageDescriptionSchema = cpText(2000);
export const bookingPageChangesSchema = obj({
  title: bookingPageTitleSchema, description: bookingPageDescriptionSchema.nullable(),
}).partial().refine((changes) => Object.keys(changes).length > 0, "Name at least one field to change");
export const updateBookingPageRequestSchema = obj({ changes: bookingPageChangesSchema });
export const bookingPageUpdatedSchema = obj({
  pageId: idSchema, title: z.string(), description: z.string().nullable(), changed: z.boolean(),
});
export const updateBookingPageResponseSchema = actionOutSchema(bookingPageUpdatedSchema).extend({ replayed: z.boolean() });
export const updateBookingPageCommandSchema = idCmdSchema(
  BOOKING_PAGE_UPDATE_ACTION, "booking_page", obj({ pageId: idSchema, changes: bookingPageChangesSchema }),
  "pageId", "The page and the target differ",
);
export type BookingPageChanges = z.infer<typeof bookingPageChangesSchema>;
export type BookingPageUpdated = z.infer<typeof bookingPageUpdatedSchema>;
