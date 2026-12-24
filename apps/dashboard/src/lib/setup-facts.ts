/** The one-screen setup form of the `general` template (industry-templates.md IT-7, IT-12). */
import {
  applyTemplateRequestSchema, bookingTimeZoneSchema, GENERAL_TEMPLATE_ID, weeklyFromHours, WEEKDAYS,
  type ApplyTemplateRequest, type BusinessProfile, type SetupFacts, type Weekday,
} from "@zs/contracts";
import { zoneName } from "./agents";
import type { BusinessProfileView } from "./api/types";
import {
  hoursInput, parseServices, serverFieldMessage, toBusinessForm, WEEKDAY_NAMES, type BusinessForm,
} from "./business-profile";
import { listed } from "./plural";
import { hoursLines, initialZone } from "./setup";

export const SETUP_FIELDS = ["displayName", "description", "services", "hours", "timeZone"] as const;
export type SetupField = (typeof SETUP_FIELDS)[number];
export type SetupForm = Pick<BusinessForm, SetupField>;
export type SetupErrors = Partial<Record<SetupField, string>>;
export type GeneralRequest = ApplyTemplateRequest & { facts: SetupFacts };
export type SetupFormRead = { ok: true; request: GeneralRequest } | { ok: false; errors: SetupErrors; days: readonly Weekday[] };

/**
 * The saved details, or nothing when this dashboard cannot read all of them. The form would show the missing ones as
 * blank, and confirming would replace what the owner never saw (business-profile.md BP-10).
 */
export const readable = (profile: BusinessProfileView | undefined) => (profile?.factsUnavailable ? undefined : profile);
/** A browser can report a zone that the server refuses, like EST5EDT. */
const zoneTaken = (zone: string) => bookingTimeZoneSchema.safeParse(zone).success;
export function toSetupForm(profile: BusinessProfile, browserZone: string): SetupForm {
  const { displayName, description, services, hours, timeZone } = toBusinessForm(profile), zone = initialZone(timeZone, browserZone);
  return { displayName, description, services, hours, timeZone: zoneTaken(zone) ? zone : "" };
}

const MESSAGES: Record<Exclude<SetupField, "hours">, string> = {
  displayName: serverFieldMessage("displayName"), timeZone: serverFieldMessage("timeZone"),
  description: "Say what your business does, in up to 2000 characters.",
  services: `Name at least one service. ${serverFieldMessage("services")}`,
};
const hoursMessage = (days: readonly Weekday[]) => days.length === 0 ? "Turn on at least one day and give it its times."
  : `Check ${listed(days.map((d) => WEEKDAY_NAMES[d]))}. An open day needs an opening time and a later closing time, `
    + "with room for one 30-minute appointment. Appointments start on the quarter hour.";

/** Checks the form with the server's own rules, so a request that leaves here is one the server can take. */
export function readSetupForm(form: SetupForm, expectedRevision: number): SetupFormRead {
  const parsed = applyTemplateRequestSchema.safeParse({
    templateId: GENERAL_TEMPLATE_ID, timeZone: form.timeZone, facts: { expectedRevision, displayName: form.displayName,
      description: form.description, services: parseServices(form.services), hours: hoursInput(form.hours) } });
  if (parsed.success && zoneTaken(form.timeZone)) return { ok: true, request: parsed.data as GeneralRequest };
  const paths = (parsed.error?.issues ?? []).map((i) => (i.path[0] === "facts" ? i.path.slice(1) : i.path));
  if (!zoneTaken(form.timeZone)) paths.push(["timeZone"]);
  const days = WEEKDAYS.filter((d) => paths.some((p) => p[0] === "hours" && p[1] === d)), errors: SetupErrors = {};
  for (const field of SETUP_FIELDS) if (paths.some((p) => p[0] === field)) errors[field] = field === "hours" ? hoursMessage(days) : MESSAGES[field];
  return { ok: false, errors, days };
}

const shown = (form: SetupForm): Record<SetupField, string> => ({
  displayName: form.displayName.trim(), description: form.description.trim(), services: parseServices(form.services).join("\n"),
  hours: hoursLines(weeklyFromHours(hoursInput(form.hours))).join(", "), timeZone: form.timeZone ? zoneName(form.timeZone) : "",
});
/** What another owner saved meanwhile, for each field that differs from what was typed. */
export function savedInstead(typed: SetupForm, profile: BusinessProfile): SetupErrors {
  const [mine, theirs] = [shown(typed), shown(toBusinessForm(profile))];
  return Object.fromEntries(SETUP_FIELDS.filter((f) => mine[f] !== theirs[f]).map((f) => [f, theirs[f] || "Not set"]));
}
