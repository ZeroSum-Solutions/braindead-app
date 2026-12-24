import { z } from "zod";
import { seatSchema, type Seat } from "./agent-tasks.js";
import { bookingTimeZoneSchema } from "./booking.js";
import { actionOutSchema, instantSchema, intRange, obj, supportedInstantSchema, tenantCmd } from "./primitives.js";

/** The briefing on Home (inbox-home.md H-9..H-12). */
export const BRIEFING_OPEN_ACTION = "home.briefing.open", BRIEFING_TARGET = "home_briefing";
/** H-10: an opened briefing stays the current one this long; a first one covers this much. */
export const BRIEFING_CURRENT_MS = 4 * 3_600_000, FIRST_BRIEFING_MS = 24 * 3_600_000;

/** Where a line leads. Each app maps it to its own screen. */
export const briefingTargetSchema = z.enum(["approvals", "inbox", "calendar", "customers", "agents", "setup"]);
export type BriefingTarget = z.infer<typeof briefingTargetSchema>;
interface LineDefinition { readonly target: BriefingTarget; readonly seat: Seat | null; readonly text: (n: number) => string }
const line = (target: BriefingTarget, seat: Seat | null, one: string, many: string): LineDefinition =>
  Object.freeze({ target, seat, text: (n: number) => (n === 1 ? one : many).replace("#", String(n)) });
/** H-9, H-11: every line there is, in the order shown. `#` is the figure, and the only one in its line. */
export const BRIEFING_LINES = Object.freeze({
  approvals: line("approvals", null, "# approval waits for you.", "# approvals wait for you."),
  threads: line("inbox", null, "# conversation waits for you.", "# conversations wait for you."),
  bookings_today: line("calendar", null, "# booking today.", "# bookings today."),
  new_leads: line("customers", null, "# new lead.", "# new leads."),
  reply_drafts: line("agents", "assistant", "Your Assistant drafted # reply.", "Your Assistant drafted # replies."),
  reminders: line("agents", "front_desk", "Your Front desk queued # appointment reminder.", "Your Front desk queued # appointment reminders."),
  review_requests: line("agents", "front_desk", "Your Front desk queued # review request.", "Your Front desk queued # review requests."),
});
export type BriefingLineKind = keyof typeof BRIEFING_LINES;
export const BRIEFING_LINE_KINDS = Object.freeze(Object.keys(BRIEFING_LINES)) as readonly BriefingLineKind[];

/** H-11: a line says its own figure once and no other, so wording that changes a figure is refused. */
export const briefingLineSchema = obj({
  kind: z.enum(BRIEFING_LINE_KINDS as [BriefingLineKind, ...BriefingLineKind[]]), seat: seatSchema.nullable(),
  count: intRange(1, Number.MAX_SAFE_INTEGER), text: z.string().min(1).max(200), target: briefingTargetSchema,
}).refine((l) => (l.text.match(/\p{N}+(?:[.,]\p{N}+)*/gu) ?? []).join(" ") === String(l.count),
  { message: "The text must name the count and no other figure", path: ["text"] });
export type BriefingLine = z.infer<typeof briefingLineSchema>;
export const briefingLine = (kind: BriefingLineKind, count: number): BriefingLine => {
  const { target, seat, text } = BRIEFING_LINES[kind];
  return { kind, seat, count, text: text(count), target };
};

/** H-12: what a tenant with no data does next. */
export const BRIEFING_SETUP_STEPS = Object.freeze({
  choose_template: "Your business isn't set up yet. Choose a template to start.",
  publish_booking_page: "Your booking page is off. Turn it on so customers can book.",
  share_booking_page: "Your booking page is on. Share its link to get your first booking.",
});
export type BriefingSetupStep = keyof typeof BRIEFING_SETUP_STEPS;
const setupStepSchema = z.enum(Object.keys(BRIEFING_SETUP_STEPS) as [BriefingSetupStep, ...BriefingSetupStep[]]);

export const briefingQuerySchema = obj({ zone: bookingTimeZoneSchema.default("UTC") });
export type BriefingQuery = z.infer<typeof briefingQuerySchema>;
export const homeBriefingSchema = obj({
  asOf: instantSchema, zone: bookingTimeZoneSchema, since: instantSchema, opened: z.boolean(),
  lines: z.array(briefingLineSchema).max(BRIEFING_LINE_KINDS.length),
  setup: obj({ step: setupStepSchema, text: z.string().min(1).max(200), target: briefingTargetSchema }).nullable(),
});
export type HomeBriefing = z.infer<typeof homeBriefingSchema>;
export const BRIEFING_QUIET = "Nothing waits for you, nothing is booked today and nothing is new.";
/** What a screen shows and reads aloud, in this order. */
export const briefingText = (b: Pick<HomeBriefing, "lines" | "setup">): string =>
  b.lines.length > 0 ? b.lines.map((l) => l.text).join(" ") : b.setup?.text ?? BRIEFING_QUIET;

export const openBriefingRequestSchema = obj({ asOf: supportedInstantSchema });
export const openBriefingCommandSchema = tenantCmd(BRIEFING_TARGET)(BRIEFING_OPEN_ACTION, openBriefingRequestSchema);
export const openBriefingOutputSchema = actionOutSchema(obj({ openedAt: instantSchema, since: instantSchema }));
export type OpenBriefingOutput = z.infer<typeof openBriefingOutputSchema>;
