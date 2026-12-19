import { z } from "zod";
import { actionOutSchema, cpText, idSchema, instantSchema, int, obj, revInt, tenantCmdSchema, uniqueLower } from "./primitives.js";
import { bookingTimeZoneSchema } from "./booking.js";
import { activeCurrencyCodeSchema, currencyCodeSchema } from "./currency.js";

/** Business profile (business-profile.md BP-1..BP-21). */
export const COUNTRY_CODES: readonly string[] = Object.freeze((
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ "
  + "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO "
  + "FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE "
  + "JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO "
  + "MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW "
  + "PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM "
  + "TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" "));
const countryCodes = new Set(COUNTRY_CODES);
export const countryCodeSchema = z.string().refine(
  (code) => countryCodes.has(code), "Expected an ISO 3166-1 alpha-2 country code such as US",
);
const line = cpText(120);
export const businessDisplayNameSchema = line;
export const businessLegalNameSchema = cpText(200);
export const businessPhoneSchema = z.string().regex(/^\+[0-9]{8,15}$/, "Expected an international number such as +14155550123");
export const businessTimeZoneSchema = bookingTimeZoneSchema;
export const postalAddressSchema = obj({
  line1: line, line2: line.optional(), city: line, region: line.optional(), postalCode: line.optional(), country: countryCodeSchema,
});
export type PostalAddress = z.infer<typeof postalAddressSchema>;
export const businessDescriptionSchema = cpText(2000);
export const BUSINESS_SERVICES_MAX = 20;
export const BUSINESS_SERVICE_NAME_MAX = 80;
export const businessServicesSchema = z.array(cpText(BUSINESS_SERVICE_NAME_MAX, true))
  .max(BUSINESS_SERVICES_MAX, `Expected at most ${BUSINESS_SERVICES_MAX} services`).refine(uniqueLower, "Each service must be named once");

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
const clockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "Expected a time such as 09:00");
const closingTime = z.string().regex(/^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/, "Expected a time such as 17:30, or 24:00 for midnight");
export const openingTimesSchema = obj({ open: clockTime, close: closingTime })
  .refine((day) => day.open < day.close, { message: "Expected the closing time after the opening time", path: ["close"] });
const nullableTimes = openingTimesSchema.nullable();
export const businessHoursSchema = obj(
  Object.fromEntries(WEEKDAYS.map((d) => [d, nullableTimes])) as Record<Weekday, typeof nullableTimes>,
).refine((h) => WEEKDAYS.some((d) => h[d] !== null), "Name at least one open day, or clear the hours");
export type BusinessHours = z.infer<typeof businessHoursSchema>;

export const BUSINESS_TONE_MAX = 500;
export const businessToneSchema = cpText(BUSINESS_TONE_MAX);
export const BUSINESS_POLICIES_MAX = 10;
export const BUSINESS_POLICY_TITLE_MAX = 60;
export const BUSINESS_POLICY_TEXT_MAX = 1000;
export const businessPolicyInputSchema = obj({ title: cpText(BUSINESS_POLICY_TITLE_MAX, true), text: cpText(BUSINESS_POLICY_TEXT_MAX) });
export type BusinessPolicyInput = z.infer<typeof businessPolicyInputSchema>;
export const businessPoliciesInputSchema = z.array(businessPolicyInputSchema)
  .max(BUSINESS_POLICIES_MAX, `Expected at most ${BUSINESS_POLICIES_MAX} policies`)
  .refine((policies) => uniqueLower(policies.map((p) => p.title)), "Each policy must have its own title");

export const factMarkSchema = obj({ setBy: idSchema, setAt: instantSchema, revision: revInt(2) });
export type FactMark = z.infer<typeof factMarkSchema>;
export const businessPolicySchema = obj({ title: z.string(), text: z.string(), ...factMarkSchema.shape });
export type BusinessPolicy = z.infer<typeof businessPolicySchema>;
export const MARKED_FACTS = ["displayName", "description", "services", "timeZone", "hours", "tone", "policies"] as const;
export type MarkedFact = (typeof MARKED_FACTS)[number];
const optMark = factMarkSchema.optional();
export const factMarksSchema = obj(
  Object.fromEntries(MARKED_FACTS.map((k) => [k, optMark])) as Record<MarkedFact, typeof optMark>,
);
export type FactMarks = z.infer<typeof factMarksSchema>;

export const businessProfileSchema = obj({
  displayName: businessDisplayNameSchema, legalName: businessLegalNameSchema.nullable(),
  phoneE164: businessPhoneSchema.nullable(), timeZone: businessTimeZoneSchema.nullable(), currency: currencyCodeSchema,
  postalAddress: postalAddressSchema.nullable(), description: businessDescriptionSchema.nullable(),
  services: businessServicesSchema, hours: businessHoursSchema.nullable(), tone: businessToneSchema.nullable(),
  policies: z.array(businessPolicySchema), factMarks: factMarksSchema, revision: revInt(1), updatedAt: instantSchema,
});
export type BusinessProfile = z.infer<typeof businessProfileSchema>;
/** BP-21 / hub-access.md H-6: automation-safe projection omitting factMarks and policy attribution. */
export const agentBusinessProfileSchema = businessProfileSchema.omit({ factMarks: true }).extend({
  policies: z.array(obj({ title: z.string(), text: z.string() })),
});
export type AgentBusinessProfile = z.infer<typeof agentBusinessProfileSchema>;
export const automationBusinessProfileSchema = agentBusinessProfileSchema;
export type AutomationBusinessProfile = AgentBusinessProfile;

export const businessProfileChangesSchema = businessProfileSchema
  .omit({ factMarks: true, revision: true, updatedAt: true })
  .extend({ currency: activeCurrencyCodeSchema, policies: businessPoliciesInputSchema })
  .partial().refine((changes) => Object.keys(changes).length > 0, "Name at least one field to change");
export type BusinessProfileChanges = z.infer<typeof businessProfileChangesSchema>;
export const updateBusinessProfileRequestSchema = obj({ expectedRevision: revInt(1), changes: businessProfileChangesSchema });
export type UpdateBusinessProfileRequest = z.infer<typeof updateBusinessProfileRequestSchema>;

/** Tolerant rolling-deploy reader (BP-10): unknown keys dropped, facts checked by client. */
const postalAddressReadSchema = z.object({
  line1: z.string(), line2: z.string().optional(), city: z.string(),
  region: z.string().optional(), postalCode: z.string().optional(), country: z.string(),
});
export const businessProfileReadSchema = z.object({
  displayName: z.string(), legalName: z.string().nullable(), phoneE164: z.string().nullable(),
  timeZone: z.string().nullable(), currency: z.string(), postalAddress: postalAddressReadSchema.nullable(),
  description: z.string().nullable().optional(), services: z.array(z.string()).optional(),
  hours: z.unknown().optional(), tone: z.unknown().optional(), policies: z.unknown().optional(),
  factMarks: z.unknown().optional(), revision: int, updatedAt: z.string(),
});
export const BUSINESS_PROFILE_TARGET = "business_profile";
export const updateBusinessProfileCommandSchema = tenantCmdSchema(
  "business.profile.update", BUSINESS_PROFILE_TARGET, updateBusinessProfileRequestSchema);
export const businessProfileOutputSchema = actionOutSchema(businessProfileSchema);
