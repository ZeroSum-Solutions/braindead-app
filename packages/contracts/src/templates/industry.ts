import { z } from "zod";
import { actionOutSchema, idSchema, instantSchema, int, obj, posInt, unique, ValidationFailed } from "../primitives.js";
import { bookingResourceSchema, bookingTimeZoneSchema, weeklyAvailabilityRuleSchema, type WeeklyAvailabilityRule } from "../booking.js";
import { parseTemplateDraft, templatedKindSchema, type TemplatedKind } from "../templates.js";
import { deliveryChannelSchema } from "../delivery.js";

/** Industry templates (industry-templates.md IT-1..IT-11). */
export const INDUSTRY_TEMPLATE_IDS = ["jewelry", "crafts", "agency", "fitness"] as const;
export const industryTemplateIdSchema = z.enum(INDUSTRY_TEMPLATE_IDS);
export type IndustryTemplateId = z.infer<typeof industryTemplateIdSchema>;
export const isIndustryTemplateId = (v: unknown): v is IndustryTemplateId =>
  typeof v === "string" && (INDUSTRY_TEMPLATE_IDS as readonly string[]).includes(v);
export const RECOMMENDABLE_CONNECTIONS = ["shopify", "google_calendar"] as const;
export const recommendableConnectionSchema = z.enum(RECOMMENDABLE_CONNECTIONS);
export const TEMPLATE_APPLY_ACTION = "tenant.template.apply";
export const TEMPLATE_APPLIED_EVENT = "tenant.template.applied";
export const templateApplyKey = (templateId: IndustryTemplateId) => `template:${templateId}`;
export const BOOKING_PAGE_SET_PUBLISHED_ACTION = "booking.page.set_published";

const text = (max: number) => z.string().trim().min(1).max(max);
const stageSchema = obj({ name: text(200), outcome: z.enum(["open", "won", "lost"]) });
const templateResourceSchema = obj({
  name: text(200), weekly: z.array(weeklyAvailabilityRuleSchema).min(1),
  slotLengthMinutes: int, slotStepMinutes: int, bufferBeforeMinutes: int, bufferAfterMinutes: int,
  minimumNoticeMinutes: int, bookingHorizonMinutes: int,
});
const templateMessageSchema = obj({
  agentKind: templatedKindSchema, channel: deliveryChannelSchema, subject: z.string().nullable(), body: z.string(), timingHours: int,
});
const PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";

export const industryTemplateSchema = obj({
  id: industryTemplateIdSchema, version: posInt, label: text(80), summary: text(300),
  pipeline: obj({ name: text(200), stages: z.array(stageSchema).min(3).max(8) }), resource: templateResourceSchema,
  bookingPage: obj({ title: text(200), description: text(2000), disclosureText: text(2000) }),
  messages: z.array(templateMessageSchema), recommendedConnections: z.array(recommendableConnectionSchema),
  recommendedAgents: z.array(templatedKindSchema).min(1),
}).superRefine((t, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const outcomes = t.pipeline.stages.map((s) => s.outcome);
  if (outcomes.filter((o) => o === "won").length !== 1 || outcomes.filter((o) => o === "lost").length !== 1)
    issue("A pipeline has exactly one won and one lost stage");
  if (outcomes.at(-2) !== "won" || outcomes.at(-1) !== "lost") issue("The last two stages are won, then lost");
  if (!unique(t.pipeline.stages.map((s) => s.name))) issue("Stage names are unique");
  const { name: _n, ...rules } = t.resource;
  const res = bookingResourceSchema.safeParse({ ...rules, tenantId: PLACEHOLDER_ID, id: PLACEHOLDER_ID, timeZone: "UTC", overrides: [] });
  if (!res.success) issue(`Invalid resource: ${res.error.issues[0]?.message ?? "invalid"}`);
  const kinds = t.messages.map((m) => m.agentKind);
  if (!unique(kinds)) issue("One message per agent kind");
  if (kinds.join() !== t.recommendedAgents.join()) issue("One message per recommended agent, in the same order");
  if (!unique(t.recommendedConnections)) issue("Recommended connections are unique");
  for (const { agentKind, ...draft } of t.messages) {
    try { parseTemplateDraft(agentKind, draft); }
    catch (error) { issue(`Invalid ${agentKind} message: ${error instanceof ValidationFailed ? error.message : "invalid"}`); }
  }
});
export type IndustryTemplate = z.infer<typeof industryTemplateSchema>;

const HOUR = 60, DAY = 24 * HOUR;
const win = (s: number, e: number) => [{ startMinute: s * HOUR, endMinute: e * HOUR }];
const hours = (wd: [number, number], sat?: [number, number]): WeeklyAvailabilityRule[] => [
  ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, windows: win(wd[0], wd[1]) })),
  ...(sat ? [{ weekday: 6, windows: win(sat[0], sat[1]) }] : []),
];
const stages = (open: readonly string[], won: string, lost: string) => [
  ...open.map((name) => ({ name, outcome: "open" as const })),
  { name: won, outcome: "won" as const }, { name: lost, outcome: "lost" as const },
];
const [STUDIO_DESC, DISC_APPT] = [
  "In person at our studio. We confirm the details by email.",
  "We use your details to manage this appointment and email you about it. You can opt out at any time.",
];
const DISC_FULL = "We use your details to manage this appointment and email you about it. "
  + "If you agree, we may also email you afterwards to ask how it went. You can opt out at any time.";
const msg = (kind: TemplatedKind, what: string) => kind === "appointment_reminder"
  ? {
    agentKind: kind, channel: "email" as const, timingHours: 24, subject: `Reminder: your ${what} with {business_name}`,
    body: `Hi {customer_first_name},\n\nThis is a reminder of your ${what} with {business_name} on {booking_start_local}.`
      + "\n\nYour booking: {booking_link}\n\nSee you soon,\n{business_name}",
  }
  : {
    agentKind: kind, channel: "email" as const, timingHours: 24, subject: `How was your ${what} with {business_name}?`,
    body: `Hi {customer_first_name},\n\nThank you for your ${what} with {business_name} on {booking_start_local}. `
      + "If you have a minute, we would value a short review of your visit: {review_link}\n\nThank you,\n{business_name}",
  };
const tpl = (
  id: IndustryTemplateId, label: string, summary: string, pipelineName: string, stageList: ReturnType<typeof stages>,
  resName: string, weekly: WeeklyAvailabilityRule[], slotLen: number, bufAfter: number, minNoticeH: number,
  title: string, description: string, disclosureText: string, what: string,
  recommendedConnections: ("shopify" | "google_calendar")[], withReview = true,
): IndustryTemplate => ({
  id, version: 1, label, summary, pipeline: { name: pipelineName, stages: stageList },
  resource: {
    name: resName, weekly, slotLengthMinutes: slotLen, slotStepMinutes: 15,
    bufferBeforeMinutes: 0, bufferAfterMinutes: bufAfter, minimumNoticeMinutes: minNoticeH * HOUR, bookingHorizonMinutes: 60 * DAY,
  },
  bookingPage: { title, description, disclosureText },
  messages: withReview ? [msg("appointment_reminder", what), msg("review_request", what)] : [msg("appointment_reminder", what)],
  recommendedConnections,
  recommendedAgents: withReview ? ["appointment_reminder", "review_request"] : ["appointment_reminder"],
});
const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === "object") { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); }
  return v;
};

const INDUSTRY_SPECS = [
  ["jewelry", "Jewelry: custom and bridal",
    "For jewelers who make custom and bridal pieces: from the first inquiry through the design and the deposit to delivery.",
    "Custom & bridal", ["Inquiry", "Consultation", "Design approved", "Deposit paid", "In production"], "Delivered", "Lost",
    "Consultation", [9, 17], [10, 16], 45, 15, 12, "Book a consultation", STUDIO_DESC, DISC_FULL, "consultation",
    ["shopify", "google_calendar"], true],
  ["crafts", "Ceramics and crafts: commissions",
    "For ceramicists and other makers who take commissions: from the first inquiry through the quote and the deposit to delivery.",
    "Commissions", ["Inquiry", "Quote sent", "Deposit paid", "In the studio"], "Delivered", "Lost",
    "Studio visit", [9, 17], [10, 16], 30, 15, 12, "Visit the studio", STUDIO_DESC, DISC_FULL, "studio visit",
    ["shopify", "google_calendar"], true],
  ["agency", "AI and business agency",
    "For agencies that sell AI and business services: from the first lead through the discovery call and the proposal to a signed client.",
    "Client pipeline", ["Lead", "Discovery call", "Proposal sent", "Negotiation"], "Won", "Lost",
    "Discovery call", [9, 17], undefined, 30, 0, 12, "Book a discovery call",
    "A video call. We confirm the details by email.", DISC_APPT, "discovery call", ["google_calendar"], false],
  ["fitness", "Gym or personal trainer",
    "For gyms and personal trainers winning new clients: from the first lead through a free intro session to a signed-up client.",
    "New clients", ["Lead", "Intro booked", "Intro done", "Offer made"], "Signed up", "Lost",
    "Free intro session", [6, 20], [8, 14], 30, 15, 2, "Book a free intro",
    "At the gym. Wear training clothes. We confirm the details by email.", DISC_FULL, "intro session", ["google_calendar"], true],
] as const;
export const INDUSTRY_TEMPLATES: Readonly<Record<IndustryTemplateId, IndustryTemplate>> = deepFreeze(
  Object.fromEntries(INDUSTRY_SPECS.map(([
    id, label, summary, pName, open, won, lost, rName, wd, sat, slotLen, buf, notice,
    title, desc, disc, what, conns, withReview,
  ]) => [id, tpl(id, label, summary, pName, stages(open, won, lost), rName, hours([...wd], sat ? [...sat] : undefined),
    slotLen, buf, notice, title, desc, disc, what, [...conns], withReview)])) as Record<IndustryTemplateId, IndustryTemplate>,
);
export const firstOpenStageIndex = (t: IndustryTemplate) => t.pipeline.stages.findIndex((s) => s.outcome === "open");

const previewMessageSchema = obj({
  agentKind: templatedKindSchema, channel: deliveryChannelSchema, subject: z.string().nullable(),
  timingHours: int, timing: z.enum(["before", "after"]),
});
export const industryTemplatePreviewSchema = obj({
  id: industryTemplateIdSchema, version: posInt, label: z.string(), summary: z.string(),
  pipeline: obj({ name: z.string(), stages: z.array(stageSchema) }), resource: templateResourceSchema,
  bookingPage: obj({ title: z.string(), description: z.string(), disclosureText: z.string() }),
  messages: z.array(previewMessageSchema), recommendedConnections: z.array(recommendableConnectionSchema),
  recommendedAgents: z.array(templatedKindSchema),
});
export type IndustryTemplatePreview = z.infer<typeof industryTemplatePreviewSchema>;
const MESSAGE_TIMING: Readonly<Record<TemplatedKind, "before" | "after">> = Object.freeze({
  appointment_reminder: "before", review_request: "after",
});
export const industryTemplatePreview = (t: IndustryTemplate): IndustryTemplatePreview => industryTemplatePreviewSchema.parse({
  ...t, messages: t.messages.map(({ body: _b, ...m }) => ({ ...m, timing: MESSAGE_TIMING[m.agentKind] })),
});

export const appliedSetupSchema = obj({
  templateId: industryTemplateIdSchema, templateVersion: posInt, appliedAt: instantSchema,
  pipelineId: idSchema, resourceId: idSchema, bookingPageId: idSchema,
  bookingPageTitle: z.string(), bookingUrl: z.string().nullable(), published: z.boolean(),
});
export type AppliedSetup = z.infer<typeof appliedSetupSchema>;
export const setupReadSchema = obj({
  applied: appliedSetupSchema.nullable(), timeZone: z.string().nullable(), templates: z.array(industryTemplatePreviewSchema),
});
export type SetupRead = z.infer<typeof setupReadSchema>;
export const applyTemplateRequestSchema = obj({ templateId: z.string().min(1).max(64), timeZone: z.string().min(1).max(100) });
export const applyTemplatePayloadSchema = obj({ templateId: industryTemplateIdSchema, timeZone: bookingTimeZoneSchema });
export const templateAppliedSchema = obj({
  templateId: industryTemplateIdSchema, templateVersion: posInt, timeZone: z.string(), appliedAt: instantSchema,
  pipelineId: idSchema, stageIds: z.array(idSchema), resourceId: idSchema, bookingPageId: idSchema,
  messageTemplateIds: z.array(idSchema),
});
export type TemplateApplied = z.infer<typeof templateAppliedSchema>;
export const applyTemplateResponseSchema = actionOutSchema(templateAppliedSchema).extend({ replayed: z.boolean() });
export type ApplyTemplateResponse = z.infer<typeof applyTemplateResponseSchema>;
export const setBookingPagePublishedRequestSchema = obj({ published: z.boolean() });
export const bookingPagePublishedSchema = obj({ pageId: idSchema, published: z.boolean(), changed: z.boolean() });
export type BookingPagePublished = z.infer<typeof bookingPagePublishedSchema>;
export const setBookingPagePublishedResponseSchema = actionOutSchema(bookingPagePublishedSchema).extend({ replayed: z.boolean() });
