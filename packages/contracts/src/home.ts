import { z } from "zod";
import { actionOutSchema, idCmdSchema, idSchema, intRange, nonnegInt, obj, safeRevInt } from "./primitives.js";
import { bookingInstantSchema, bookingTimeZoneSchema } from "./booking.js";
import { crmInstantSchema, dealRecordSchema } from "./crm.js";
import { currencyCodeSchema, storedCurrencyCodeSchema } from "./currency.js";

/** M3c Home and deal details (inbox-home.md H-1..H-6). */
export const leadSourceSchema = z.enum(["website", "referral", "phone", "email", "walk_in", "social", "ads", "other"]);
export type LeadSource = z.infer<typeof leadSourceSchema>;
export const stageOutcomeSchema = z.enum(["open", "won", "lost"]);
export type StageOutcome = z.infer<typeof stageOutcomeSchema>;
const amountMinorSchema = intRange(0, Number.MAX_SAFE_INTEGER);
export const dealValueSchema = obj({ amountMinor: amountMinorSchema, currency: currencyCodeSchema });
export type DealValue = z.infer<typeof dealValueSchema>;
export const storedDealValueSchema = obj({ amountMinor: amountMinorSchema, currency: storedCurrencyCodeSchema });
export const dealDetailsSchema = obj({
  value: storedDealValueSchema.nullable(), leadSource: leadSourceSchema.nullable(), wonAt: crmInstantSchema.nullable(),
});
export const dealSummarySchema = obj({ ...dealRecordSchema.shape, ...dealDetailsSchema.shape });
export type DealSummary = z.infer<typeof dealSummarySchema>;
export const setDealDetailsInputSchema = obj({
  dealId: idSchema, expectedRevision: safeRevInt(Number.MAX_SAFE_INTEGER - 1),
  value: dealValueSchema.nullable(), leadSource: leadSourceSchema.nullable(),
});
export const setDealDetailsCommandSchema = idCmdSchema("crm.deal.set-details", "deal", setDealDetailsInputSchema, "dealId");
export const setDealDetailsOutputSchema = actionOutSchema(dealSummarySchema);
export const setDealDetailsRequestSchema = setDealDetailsInputSchema.omit({ dealId: true });
export type SetDealDetailsRequest = z.infer<typeof setDealDetailsRequestSchema>;
export const weekStartSchema = z.enum(["monday", "sunday"]);
export const resultsQuerySchema = obj({ zone: bookingTimeZoneSchema.default("UTC"), weekStart: weekStartSchema.default("monday") });
export type ResultsQuery = z.infer<typeof resultsQuerySchema>;
export const weekCompareSchema = obj({ thisWeek: nonnegInt, lastWeek: nonnegInt });
const bySource = <S extends z.ZodType<string>>(source: S) => z.array(obj({ source, ...weekCompareSchema.shape }));
export const leadOriginSchema = z.enum(["website", "manual"]);
export const bookingOriginSchema = z.enum(["website", "owner"]);
export const revenueSourceSchema = z.union([leadSourceSchema, z.literal("unset")]);
const rangeSchema = obj({ from: bookingInstantSchema, to: bookingInstantSchema });
export const homeResultsSchema = obj({
  zone: bookingTimeZoneSchema, weekStart: weekStartSchema, thisWeek: rangeSchema, lastWeek: rangeSchema,
  leads: obj({ ...weekCompareSchema.shape, bySource: bySource(leadOriginSchema) }),
  bookings: obj({ ...weekCompareSchema.shape, bySource: bySource(bookingOriginSchema) }),
  wonDeals: weekCompareSchema,
  revenue: z.array(obj({ currency: storedCurrencyCodeSchema, ...weekCompareSchema.shape, bySource: bySource(revenueSourceSchema) })),
});
export type HomeResults = z.infer<typeof homeResultsSchema>;
export type LeadOrigin = z.infer<typeof leadOriginSchema>; export type RevenueSource = z.infer<typeof revenueSourceSchema>;
export type SetDealDetailsCommand = z.infer<typeof setDealDetailsCommandSchema>;
export type SetDealDetailsInput = z.infer<typeof setDealDetailsInputSchema>;
export type SetDealDetailsOutput = z.infer<typeof setDealDetailsOutputSchema>; export type WeekStart = z.infer<typeof weekStartSchema>;
