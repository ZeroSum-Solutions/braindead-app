import { z } from "zod";
import {
  actionOutSchema, emptyObjectSchema, idCmdSchema, idSchema, int, obj, pageQuerySchema, pageSchema, postgresText,
} from "./primitives.js";
import { bookingInstantSchema, bookingOutcomeSchema, bookingRecordSchema, bookingTimeZoneSchema } from "./booking.js";
import { contactEmailInputSchema, contactPhoneSchema, crmInstantSchema } from "./crm.js";

/** M3a public intake boundary (public-intake.md P-5..P-12). */
const pgText = (max: number) => postgresText(0, max, "Invalid Postgres text");
export const intakeChannelSchema = z.enum(["booking_page", "widget"]);
export const intakeStatusSchema = z.enum(["new_contact", "possible_match", "linked", "rejected"]);
export type IntakeStatus = z.infer<typeof intakeStatusSchema>;
export const intakeConsentPurpose = "marketing_updates";
const visitorNameSchema = pgText(400).transform((v) => v.trim()).pipe(z.string().min(1, "Name is required").max(200));
const notesSchema = pgText(2000).transform((v) => v.trim()).pipe(z.string().max(1000)).transform((v) => (v === "" ? null : v));

export const publicBookingRequestBodySchema = obj({
  resourceId: idSchema, startsAt: bookingInstantSchema, name: visitorNameSchema,
  email: contactEmailInputSchema, phone: contactPhoneSchema.nullable().default(null),
  notes: notesSchema.nullable().default(null), consent: obj({ email: z.boolean(), sms: z.boolean() }),
  disclosureVersion: pgText(50).pipe(z.string().min(1)), channel: intakeChannelSchema,
  website: z.literal(""), botToken: pgText(2048).optional(),
});
export const publicIdempotencyKeySchema = z.uuid().toLowerCase();
export const publicBookingRequestInputSchema = obj({
  bookingId: idSchema, intakeItemId: idSchema, contactId: idSchema, pageId: idSchema, resourceId: idSchema,
  startsAt: bookingInstantSchema, name: postgresText(1, 200), email: contactEmailInputSchema,
  phone: contactPhoneSchema.nullable(), notes: postgresText(1, 1000).nullable(),
  consent: obj({ email: z.boolean(), sms: z.boolean() }), disclosureVersion: postgresText(1, 50), channel: intakeChannelSchema,
});
export const publicBookingRequestCommandSchema = idCmdSchema(
  "booking.public_request", "booking", publicBookingRequestInputSchema, "bookingId");
export const publicBookingRequestResultSchema = obj({
  bookingId: idSchema, intakeItemId: idSchema, resourceId: idSchema, startsAt: bookingInstantSchema,
  endsAt: bookingInstantSchema, outcome: z.enum(["new_contact", "possible_match"]), contactId: idSchema.nullable(),
});
export const publicBookingRequestOutputSchema = actionOutSchema(publicBookingRequestResultSchema);
/** P-6: uniform reply regardless of whether the visitor matched an existing contact. */
export const publicBookingReplySchema = obj({
  requestId: idSchema, status: z.literal("confirmed"), resourceId: idSchema, startsAt: bookingInstantSchema, endsAt: bookingInstantSchema,
});
export const publicPageSchema = obj({
  businessName: z.string(), title: z.string(), description: z.string().nullable(),
  resources: z.array(obj({ id: idSchema, name: z.string().nullable(), timeZone: bookingTimeZoneSchema, slotLengthMinutes: int })),
  disclosure: obj({ version: z.string(), text: z.string() }),
});
export type PublicPage = z.infer<typeof publicPageSchema>;
export const bookingPageSummarySchema = obj({
  id: idSchema, title: z.string(), description: z.string().nullable(), published: z.boolean(),
  disclosureVersion: z.string(), resourceIds: z.array(idSchema), publicKey: z.string(),
  bookingUrl: z.string(), embedScript: z.string(), embedIframe: z.string(),
});
export type BookingPageSummary = z.infer<typeof bookingPageSummarySchema>;
export const intakeConsentRecordSchema = obj({
  status: z.enum(["granted", "denied"]), purpose: z.string(), disclosureVersion: z.string(),
  disclosureText: z.string(), source: z.string(), recordedAt: crmInstantSchema,
});
export const intakeItemRecordSchema = obj({
  id: idSchema, tenantId: idSchema, kind: z.literal("booking_request"), status: intakeStatusSchema,
  channel: intakeChannelSchema, pageId: idSchema,
  submitted: obj({ name: z.string(), email: z.string(), phone: z.string().nullable(), notes: z.string().nullable() }),
  matchedContactIds: z.array(idSchema), contactId: idSchema.nullable(),
  consent: obj({ email: intakeConsentRecordSchema.nullable(), sms: intakeConsentRecordSchema.nullable() }),
  booking: obj({ id: idSchema, resourceId: idSchema, startsAt: bookingInstantSchema, endsAt: bookingInstantSchema }).nullable(),
  reviewedAt: crmInstantSchema.nullable(), createdAt: crmInstantSchema,
});
export type IntakeItemRecord = z.infer<typeof intakeItemRecordSchema>;
export const intakeItemPageSchema = pageSchema(intakeItemRecordSchema);
export type IntakeItemPage = z.infer<typeof intakeItemPageSchema>;
export const listIntakeItemsQuerySchema = pageQuerySchema.extend({ status: intakeStatusSchema.optional() });
export type ListIntakeItemsQuery = z.infer<typeof listIntakeItemsQuerySchema>;
export const linkIntakeItemRequestSchema = obj({ contactId: idSchema });
export const rejectIntakeItemRequestSchema = emptyObjectSchema;
export const linkIntakeItemInputSchema = obj({ intakeItemId: idSchema, contactId: idSchema });
export const linkIntakeItemCommandSchema = idCmdSchema("intake.item.link", "intake_item", linkIntakeItemInputSchema, "intakeItemId");
export const rejectIntakeItemInputSchema = obj({ intakeItemId: idSchema });
export const rejectIntakeItemCommandSchema = idCmdSchema(
  "intake.item.reject", "intake_item", rejectIntakeItemInputSchema, "intakeItemId");
export const intakeItemOutputSchema = actionOutSchema(intakeItemRecordSchema);
export const bookingSummarySchema = obj({
  ...bookingRecordSchema.shape, source: z.enum(["owner", "website"]), intakeItemId: idSchema.nullable(),
  outcome: bookingOutcomeSchema.nullable().optional(),
  customer: obj({ contactId: idSchema.nullable(), name: z.string().nullable(), status: intakeStatusSchema }).nullable(),
});
export type BookingSummary = z.infer<typeof bookingSummarySchema>; export type IntakeChannel = z.infer<typeof intakeChannelSchema>;
export type IntakeConsentRecord = z.infer<typeof intakeConsentRecordSchema>;
export type IntakeItemOutput = z.infer<typeof intakeItemOutputSchema>;
export type LinkIntakeItemCommand = z.infer<typeof linkIntakeItemCommandSchema>;
export type LinkIntakeItemRequest = z.infer<typeof linkIntakeItemRequestSchema>;
export type PublicBookingReply = z.infer<typeof publicBookingReplySchema>;
export type PublicBookingRequestCommand = z.infer<typeof publicBookingRequestCommandSchema>;
export type PublicBookingRequestInput = z.infer<typeof publicBookingRequestInputSchema>;
export type PublicBookingRequestResult = z.infer<typeof publicBookingRequestResultSchema>;
export type RejectIntakeItemCommand = z.infer<typeof rejectIntakeItemCommandSchema>;
