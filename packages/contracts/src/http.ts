import { z } from "zod";
import { bookingInstantSchema, bookingTimeZoneSchema } from "./booking.js";
import { contactRecordSchema, createDealInputSchema, createOrFindContactInputSchema, moveDealStageInputSchema } from "./crm.js";
import { dealSummarySchema } from "./home.js";
import { bookingSummarySchema } from "./intake.js";
import { idSchema, int, isPostgresText, jsonValueSchema, obj, pageQuerySchema, pageSchema } from "./primitives.js";

/** M1 edge boundary shared by HTTP API and MCP tools. Server-reserved prefixes prevent member key collisions. */
export const SERVER_IDEMPOTENCY_PREFIXES = Object.freeze([
  "approval:", "public:", "unsubscribe:", "sms-inbound:", "sms-status:", "email-feedback:", "inbox:",
  "activepieces:", "oauth-google:", "agent:", "transcript:", "image-job:", "enrichment:", "twilio-voice:",
  "document-intake:", "connect:", "template:", "outreach:", "manage:", "confirm:", "email-inbound:",
] as const);
const missingKeyMsg = "An idempotency key is required: send a unique value, such as a UUID, once per operation and reuse it "
  + "when you retry (the Idempotency-Key header over HTTP, idempotencyKey in a tool call).";
export const idempotencyKeySchema = z
  .string({ error: (issue) => (issue.input === undefined ? missingKeyMsg : "The idempotency key must be a string, such as a UUID.") })
  .min(1, "The idempotency key must not be empty.").max(200, "The idempotency key is at most 200 characters.")
  .refine(isPostgresText, "Text is not valid in Postgres")
  .refine((key) => !SERVER_IDEMPOTENCY_PREFIXES.some((p) => key.toLowerCase().startsWith(p)),
    "Idempotency-Key uses a prefix the server reserves");

/** P1-2: attach idempotencyKey without dropping strictness or refinements on ZodObject schemas. */
export const withIdempotencyKey = <T extends z.ZodObject>(schema: T) => schema.safeExtend({ idempotencyKey: idempotencyKeySchema });
export const keyedToolSchema = <Shape extends z.ZodRawShape>(shape: Shape) => obj({ idempotencyKey: idempotencyKeySchema, ...shape });
export const accessTokenClaimsSchema = z.object({ sub: idSchema, session_id: idSchema, app_metadata: z.object({ tenant_id: idSchema }) });
export const createBookingRequestSchema = obj({ resourceId: idSchema, startsAt: bookingInstantSchema });
export type CreateBookingRequest = z.infer<typeof createBookingRequestSchema>;

const contact = createOrFindContactInputSchema.shape;
export const upsertContactRequestSchema = obj({
  displayName: contact.displayName.default(null), email: contact.email.default(null), phone: contact.phone.default(null),
  mode: contact.mode.default("interactive"), consent: contact.consent.default({ email: null, sms: null }),
}).refine((v) => v.email !== null || v.phone !== null, "At least one identity is required");
export type UpsertContactRequest = z.input<typeof upsertContactRequestSchema>;
export const upsertContactKeyedSchema = withIdempotencyKey(upsertContactRequestSchema);
export type UpsertContactKeyed = z.input<typeof upsertContactKeyedSchema>;

const deal = createDealInputSchema.shape;
export const createDealRequestSchema = obj({
  contactId: deal.contactId, pipelineId: deal.pipelineId, stageId: deal.stageId, title: deal.title,
});
export type CreateDealRequest = z.infer<typeof createDealRequestSchema>;
const move = moveDealStageInputSchema.shape;
export const moveDealStageRequestSchema = obj({
  pipelineId: move.pipelineId, stageId: move.stageId, expectedRevision: move.expectedRevision,
});
export type MoveDealStageRequest = z.infer<typeof moveDealStageRequestSchema>;

export const listBookingsQuerySchema = pageQuerySchema.extend({
  resourceId: idSchema.optional(), from: bookingInstantSchema.optional(), to: bookingInstantSchema.optional(),
  contactId: idSchema.optional(), status: z.enum(["confirmed", "cancelled", "all"]).default("confirmed"),
}).refine((v) => !v.from || !v.to || v.from < v.to, "Range must have positive length");
export type ListBookingsQuery = z.infer<typeof listBookingsQuerySchema>;
export const listDealsQuerySchema = pageQuerySchema.extend({ pipelineId: idSchema.optional(), contactId: idSchema.optional() });
export type ListDealsQuery = z.infer<typeof listDealsQuerySchema>;

export const MAX_CONTACT_IDS = 100;
const uuidText = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const listContactsQuerySchema = pageQuerySchema.extend({
  search: z.string().trim().max(200).refine(isPostgresText, "Text is not valid in Postgres").optional(),
  sort: z.enum(["recent", "name"]).default("recent"),
  ids: z.string().regex(
    new RegExp(`^${uuidText}(,${uuidText}){0,${MAX_CONTACT_IDS - 1}}$`),
    `Up to ${MAX_CONTACT_IDS} comma-separated contact IDs`,
  ).optional(),
});
export type ListContactsQuery = z.infer<typeof listContactsQuerySchema>;

export const slotsQuerySchema = obj({
  resourceId: idSchema, from: bookingInstantSchema, to: bookingInstantSchema, zone: bookingTimeZoneSchema.optional(),
}).refine((v) => v.from < v.to, "Range must have positive length")
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 31 * 86400000, "Query range must be at most 31 elapsed days");
export type SlotsQuery = z.infer<typeof slotsQuerySchema>;
export const slotsResponseSchema = obj({
  resourceId: idSchema, timeZone: bookingTimeZoneSchema, zone: bookingTimeZoneSchema,
  slots: z.array(obj({ startsAt: bookingInstantSchema, endsAt: bookingInstantSchema, localStart: z.string() })),
});
export type SlotsResponse = z.infer<typeof slotsResponseSchema>;

export const contactPageSchema = pageSchema(contactRecordSchema);
export type ContactPage = z.infer<typeof contactPageSchema>;
export const dealPageSchema = pageSchema(dealSummarySchema);
export type DealPage = z.infer<typeof dealPageSchema>;
export const bookingPageSchema = pageSchema(bookingSummarySchema);
export type BookingPage = z.infer<typeof bookingPageSchema>;
export const resourceSummarySchema = obj({
  id: idSchema, name: z.string().nullable(), timeZone: bookingTimeZoneSchema, slotLengthMinutes: int,
});
export type ResourceSummary = z.infer<typeof resourceSummarySchema>;

export const apiErrorCodeSchema = z.enum([
  "ValidationFailed", "Unauthorized", "Forbidden", "NotFound", "Conflict", "RateLimited", "Internal", "Unavailable",
]);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
export const apiErrorBodySchema = obj({
  error: obj({ code: apiErrorCodeSchema, message: z.string(), details: z.record(z.string(), jsonValueSchema) }),
});
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>;
