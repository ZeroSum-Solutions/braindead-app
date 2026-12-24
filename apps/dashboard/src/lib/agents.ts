import {
  agentKindConfigSchemas, createTemplateRevisionRequestSchema, followUpSettingsSchema, parseTemplateDraft,
  SMS_BODY_MAX, TEMPLATE_SUBJECT_MAX, TEMPLATE_TIMING_HOURS, TEMPLATE_VARIABLES, templatePlaceholders, ValidationFailed,
  type AgentKindStatus, type CreateTemplateRevisionRequest, type DeliveryChannel, type FollowUpRun, type FollowUpSettings,
  type FollowUpSkipReason, type FollowUpStatus, type FollowUpStopReason, type TemplatedKind, type TemplateRevision,
} from "@zs/contracts";
import { READ_ONLY_MESSAGE } from "./api/errors";
import { listed, plural } from "./plural";

export const STOP_REASONS: Record<FollowUpStopReason, string> = {
  global_killed: "support paused the agent", disabled: "the agent was turned off", tenant_killed: "the team stopped the agent",
  quiet_hours: "it was quiet hours", daily_cap: "it reached the daily draft limit",
  cost_cap: "it reached the daily cost limit for the writing service", stalled: "the run stopped answering, so it was closed",
  company_budget: "your agents and website tasks together reached the company's daily limit",
};
export const SKIP_REASONS: Record<FollowUpSkipReason, string> = {
  no_email: "no email address on file",
  suppressed: "their email address cannot get mail (it bounced, or they unsubscribed)",
  consent_denied: "they said no to email", contact_cap: "they already got the most follow-ups allowed for now",
  answered: "someone on the team replied first", superseded: "they sent a newer request, which gets its own follow-up",
  model_error: "the writing service did not answer", model_invalid: "the writing service's draft could not be used",
  ...STOP_REASONS,
};
export const RUN_STATUS: Record<FollowUpRun["status"], { label: string; tone: "accent" | "success" | "warn" }> = {
  running: { label: "Running", tone: "accent" },
  completed: { label: "Finished", tone: "success" },
  stopped: { label: "Stopped", tone: "warn" },
};

const pad2 = (n: number) => String(n).padStart(2, "0");
export const minuteLabel = (m: number) => `${Math.floor(m / 60) % 12 || 12}:${pad2(m % 60)} ${m % 1440 < 720 ? "AM" : "PM"}`;
export const minuteToTime = (m: number) => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
export function timeToMinute(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return Number.NaN;
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : Number.NaN;
}

const zoneNames = new Map<string, string>();
/** A zone's name can change over the years. In 1970 Kyiv had Moscow time. */
const ZONE_NAMES_AS_OF = Date.UTC(2026, 0, 1);
export function zoneName(zone: string): string {
  if (zone === "UTC") return "UTC";
  if (zoneNames.has(zone)) return zoneNames.get(zone)!;
  const city = zone.slice(zone.lastIndexOf("/") + 1).replaceAll("_", " ");
  let generic: string | undefined;
  try {
    generic = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" })
      .formatToParts(ZONE_NAMES_AS_OF).find((part) => part.type === "timeZoneName")?.value;
  } catch { generic = undefined; }
  const name = generic && generic !== city ? `${generic} (${city})` : city;
  zoneNames.set(zone, name);
  return name;
}
export const quietHoursLabel = (s: Pick<FollowUpSettings, "quietStartMinute" | "quietEndMinute" | "timeZone">) =>
  s.quietStartMinute === s.quietEndMinute
    ? "No quiet hours"
    : `${minuteLabel(s.quietStartMinute)} to ${minuteLabel(s.quietEndMinute)}, ${zoneName(s.timeZone)}`;

export interface AgentReach { runnable: boolean }
type StateBadge = { label: string; tone: "success" | "neutral" | "warn" };
function headlineState(
  status: { globalKilled: boolean; killed: unknown; settings: { enabled: boolean } },
  extra: StateBadge | null, active: boolean,
): StateBadge {
  if (status.globalKilled) return { label: "Paused by support", tone: "warn" };
  if (status.killed) return { label: "Stopped", tone: "warn" };
  if (!status.settings.enabled) return { label: "Off", tone: "neutral" };
  return extra ?? (active ? { label: "On", tone: "success" } : { label: "On, waiting", tone: "neutral" });
}
export const agentState = (status: FollowUpStatus, reach: AgentReach = { runnable: true }): StateBadge =>
  headlineState(status, !reach.runnable ? { label: "Can't draft yet", tone: "warn" } : null, status.canDraft);
export const kindState = (status: AgentKindStatus, current: TemplateRevision | null | undefined): StateBadge =>
  headlineState(status, current !== undefined && !current?.approved ? { label: "On, needs approval", tone: "warn" } : null, status.canRun);

/** Whole cents rounded up so small spend never reads as free. */
export const dollars = (micros: number) => {
  const cents = Math.ceil(micros / 10_000);
  return `$${Math.floor(cents / 100)}.${pad2(cents % 100)}`;
};
export function costLine(status: Pick<FollowUpStatus, "costSpentMicros" | "costCapMicros" | "costWarning">) {
  const text = `Writing service cost in the last 24 hours: ${dollars(status.costSpentMicros)} of ${dollars(status.costCapMicros)}.`;
  return { text: status.costWarning ? `${text} That is 80% of the limit or more.` : text, warning: status.costWarning };
}
/** agents.md G-22: what every agent and website task spent together. Null while the API does not send it, and while the business is read-only. */
export function companyCostLine({ companyBudget: b }: Pick<FollowUpStatus, "companyBudget">) {
  if (!b?.capMicros) return null;
  const text = `Your agents and website tasks together, last 24 hours: ${dollars(b.spentMicros)} of the company's daily limit of ${dollars(b.capMicros)}.`;
  return { text: b.warning ? `${text} That is 80% of the limit or more.` : text, warning: b.warning };
}

function blockedText(
  blockedBy: FollowUpStopReason | null,
  s: { quietStartMinute: number; quietEndMinute: number; timeZone: string },
  c: { disabled: string | null; verb: string; quiet: string; daily: string; cost: string; company: string | null },
): string | null {
  if (!blockedBy) return null;
  const msgs: Record<FollowUpStopReason, string | null> = {
    disabled: c.disabled, global_killed: `Support paused it. Nothing is ${c.verb} until support turns it back on.`,
    tenant_killed: `It is stopped. Nothing is ${c.verb} until an owner resumes it.`,
    quiet_hours: `It is quiet hours (${quietHoursLabel(s)}). ${c.quiet}`, daily_cap: c.daily, cost_cap: c.cost, company_budget: c.company,
    stalled: "A run stopped answering and was closed. The next run starts fresh.",
  };
  return msgs[blockedBy];
}
export function blockedSentence(status: FollowUpStatus, reach: AgentReach = { runnable: true }): string | null {
  if (!reach.runnable && !status.globalKilled && !status.killed && status.settings.enabled)
    return "No writing service is connected yet, so it drafts nothing.";
  const [spent, cap] = [dollars(status.costSpentMicros), dollars(status.costCapMicros)], shared = status.companyBudget;
  // Only a read-only business has no budget at all (G-22), and only fixing its billing helps.
  if (shared?.capMicros === 0 && (status.blockedBy === "cost_cap" || status.blockedBy === "company_budget"))
    return READ_ONLY_MESSAGE;
  if (status.blockedBy === "cost_cap" && status.costCapMicros === 0)
    return "It has no budget for the writing service, so it drafts nothing. AI drafts need a plan, and the agent's own daily limit " +
      "must be above zero.";
  return blockedText(status.blockedBy, status.settings, {
    disabled: "It is turned off. An owner can turn it on in the agent's settings.",
    verb: "drafted", quiet: "It drafts again when they end.",
    daily: `It drafted ${status.settings.maxDraftsPerDay} follow-ups in the last 24 hours, its daily limit. ` +
      "It drafts again as that count drops.",
    cost: `The writing service cost ${spent} in the last 24 hours, its daily limit of ${cap}. It drafts again as that cost drops.`,
    company: `Your agents and website tasks together used the company's daily limit${shared ? ` of ${dollars(shared.capMicros)}` : ""}. ` +
      "It drafts again as that cost drops.",
  });
}
export const kindBlockedSentence = (status: AgentKindStatus): string | null => blockedText(status.blockedBy, status.settings, {
  disabled: null, verb: "sent", quiet: "Messages wait until they end.",
  daily: "It sent the most messages allowed in a day. It sends again as that count drops.",
  cost: `The writing service cost ${dollars(status.costSpentMicros)} in the last 24 hours, its daily limit. ` +
    "Suggestions wait until that cost drops.",
  company: null, // The server never blocks these kinds with it (G-22).
});

export interface SettingsForm {
  enabled: boolean; maxDraftsPerDay: string; maxDraftsPerContact: string; contactWindowHours: string;
  waitHours: string; lookbackDays: string; quietStart: string; quietEnd: string; timeZone: string;
}
export type SettingsField = Exclude<keyof SettingsForm, "enabled">;
export const toSettingsForm = (s: FollowUpSettings): SettingsForm => ({
  enabled: s.enabled, maxDraftsPerDay: String(s.maxDraftsPerDay), maxDraftsPerContact: String(s.maxDraftsPerContact),
  contactWindowHours: String(s.contactWindowHours), waitHours: String(s.waitHours), lookbackDays: String(s.lookbackDays),
  quietStart: minuteToTime(s.quietStartMinute), quietEnd: minuteToTime(s.quietEndMinute), timeZone: s.timeZone,
});
export const FIELD_HINTS: Record<SettingsField, string> = {
  maxDraftsPerDay: "A whole number from 1 to 200.", maxDraftsPerContact: "A whole number from 1 to 10.",
  contactWindowHours: "A whole number of hours from 1 to 2,160 (90 days).",
  waitHours: "A whole number of hours from 1 to 720 (30 days).", lookbackDays: "A whole number of days from 1 to 90.",
  quietStart: "Enter a time.", quietEnd: "Enter a time.", timeZone: "Pick a time zone.",
};
const whole = (value: string) => (value.trim() === "" ? Number.NaN : Number(value));
const FORM_ALIAS: Partial<Record<keyof FollowUpSettings, SettingsField | null>> = {
  enabled: null, quietStartMinute: "quietStart", quietEndMinute: "quietEnd",
};

export function readSettingsForm(form: SettingsForm): { ok: true; settings: FollowUpSettings } | { ok: false; fields: SettingsField[] } {
  const parsed = followUpSettingsSchema.safeParse({
    enabled: form.enabled, maxDraftsPerDay: whole(form.maxDraftsPerDay), maxDraftsPerContact: whole(form.maxDraftsPerContact),
    contactWindowHours: whole(form.contactWindowHours), waitHours: whole(form.waitHours), lookbackDays: whole(form.lookbackDays),
    quietStartMinute: timeToMinute(form.quietStart), quietEndMinute: timeToMinute(form.quietEnd), timeZone: form.timeZone,
  });
  if (parsed.success) return { ok: true, settings: parsed.data };
  const fields = new Set<SettingsField>();
  for (const issue of parsed.error.issues) {
    const key = issue.path[0] as keyof FollowUpSettings;
    const field = key in FORM_ALIAS ? FORM_ALIAS[key] : (key as SettingsField);
    if (field) fields.add(field);
  }
  return { ok: false, fields: [...fields] };
}
export function timeZoneChoices(current: string): string[] {
  let zones: string[] = [];
  try { zones = Intl.supportedValuesOf("timeZone").filter((z) => z.includes("/")); } catch { zones = []; }
  return [...new Set(["UTC", current, ...zones])].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : a.localeCompare(b)));
}

export const KIND_COPY: Record<TemplatedKind, {
  title: string; description: string; sendLabel: string; noun: string;
  timingLabel: string; when: "before" | "after"; condition: string | null;
}> = {
  appointment_reminder: {
    title: "Appointment reminders", description: "Reminds each customer of their appointment, in wording an owner approved.",
    sendLabel: "Send appointment reminders", noun: "appointment reminders",
    timingLabel: "Hours before the appointment", when: "before", condition: null,
  },
  review_request: {
    title: "Review requests", sendLabel: "Send review requests", noun: "review requests",
    description: "Asks customers for a review after a visit you marked completed, in wording an owner approved. " +
      "Only customers who said yes to marketing messages get one.",
    timingLabel: "Hours after the appointment ends", when: "after",
    condition: "Sent only after the visit is marked Completed in the calendar. No-shows, cancelled and unmarked visits get none.",
  },
};
export const VARIABLE_HELP: Record<string, string> = {
  customer_first_name: "the customer's first name", business_name: "your business name",
  booking_start_local: "the appointment's date and time", booking_link: "the link to book or change an appointment",
  review_link: "your review link",
};
export const CHANNEL_LABELS: Record<DeliveryChannel, string> = { email: "Email", sms: "Text message" };
export const UNAPPROVES_WARNING = "Saving new wording un-approves sends: the approved wording stops being used at once, " +
  "and nothing is sent until an owner approves the new wording.";
export const NEEDS_APPROVAL_NOTE = "New wording is not sent until an owner approves it.";
export const ENABLE_NEEDS_REVIEW_LINK = "Review requests need your review link. Add it below and save it, then turn them on.";
export const TEMPLATE_CHANGED_MESSAGE = "The wording changed since you loaded it. The latest wording is shown. Read it, then approve it.";
export const TEMPLATE_STALE_MESSAGE = "Someone saved new wording while you were writing. It is shown above, " +
  "and your text is still here. Save again to replace it.";

export const timingSentence = (kind: TemplatedKind, hours: number) =>
  `${plural(hours, "hour", "hours")} ${KIND_COPY[kind].when} the appointment`;
export const currentRevisionOf = (state: { revisions: readonly TemplateRevision[] }) => state.revisions.find((r) => r.current) ?? null;
export function revisionState(revision: TemplateRevision): { label: string; tone: "success" | "warn" } {
  if (revision.approved) return { label: "Approved", tone: "success" };
  if (revision.pendingApprovalId) return { label: "Waiting for approval", tone: "warn" };
  return { label: revision.standing?.standing === "expired" ? "Approval ended" : "Needs approval", tone: "warn" };
}
export function kindRunToast(run: Pick<FollowUpRun, "status" | "stopReason" | "considered" | "drafted" | "skipped">): string {
  const msgs = plural(run.drafted, "message", "messages");
  if (run.status === "stopped" && run.stopReason) {
    return run.drafted > 0
      ? `Run stopped after queuing ${msgs}: ${STOP_REASONS[run.stopReason]}.`
      : `It sent nothing: ${STOP_REASONS[run.stopReason]}.`;
  }
  return run.considered === 0 ? "Run finished. Nothing to send right now." : `Run finished. Queued ${msgs}, skipped ${run.skipped}.`;
}

export interface TemplateForm { channel: DeliveryChannel; subject: string; body: string; timingHours: string }
export type TemplateField = "subject" | "body" | "timingHours";
export const toTemplateForm = (kind: TemplatedKind, revision: TemplateRevision | null): TemplateForm => revision
  ? { channel: revision.channel, subject: revision.subject ?? "", body: revision.body, timingHours: String(revision.timingHours) }
  : { channel: "email", subject: "", body: "", timingHours: String(TEMPLATE_TIMING_HOURS[kind].fallback) };
export function unknownPlaceholders(kind: TemplatedKind, ...texts: string[]): string[] {
  const allowed = new Set(TEMPLATE_VARIABLES[kind]);
  return [...new Set(texts.flatMap((t) => templatePlaceholders(t)))].filter((name) => !allowed.has(name));
}
const braces = (names: readonly string[]) => names.map((n) => `{${n}}`);
const placeholderError = (kind: TemplatedKind, unknown: readonly string[]) =>
  `${listed(braces(unknown))} ${unknown.length === 1 ? "is not a variable" : "are not variables"} ` +
  `for ${KIND_COPY[kind].noun}. Use only ${listed(braces(TEMPLATE_VARIABLES[kind]))}.`;

export function readTemplateForm(kind: TemplatedKind, form: TemplateForm, expectedRevision: number):
  { ok: true; request: CreateTemplateRevisionRequest } | { ok: false; errors: Partial<Record<TemplateField, string>> } {
  const errors: Partial<Record<TemplateField, string>> = {}, email = form.channel === "email";
  const subject = email ? form.subject.trim() : null, body = form.body.trim();
  const range = TEMPLATE_TIMING_HOURS[kind], timing = whole(form.timingHours);
  const badVars = (text: string) => { const u = unknownPlaceholders(kind, text); return u.length > 0 ? placeholderError(kind, u) : null; };
  if (subject !== null) {
    if (!subject) errors.subject = "Add a subject for the email.";
    else if (subject.length > TEMPLATE_SUBJECT_MAX) errors.subject = `A subject can be up to ${TEMPLATE_SUBJECT_MAX} characters.`;
    else { const err = badVars(subject); if (err) errors.subject = err; }
  }
  const bodyVarErr = body ? badVars(body) : null;
  if (!body) errors.body = "Write the message.";
  else if (bodyVarErr) errors.body = bodyVarErr;
  else if (!email && body.length > SMS_BODY_MAX)
    errors.body = `A text message can be up to ${SMS_BODY_MAX.toLocaleString("en-US")} characters.`;
  if (!Number.isInteger(timing) || timing < range.min || timing > range.max)
    errors.timingHours = `A whole number of hours from ${range.min} to ${range.max}.`;
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const bad = "This wording can't be used. Check it and try again.";
  try { parseTemplateDraft(kind, { channel: form.channel, subject, body, timingHours: timing }); } catch (error) {
    if (!(error instanceof ValidationFailed)) throw error;
    return { ok: false, errors: { body: /too long/.test(error.message)
      ? "The message is too long once its variables are filled in. Shorten it." : bad } };
  }
  const parsed = createTemplateRevisionRequestSchema.safeParse({
    expectedRevision, channel: form.channel, subject, body, timingHours: timing,
  });
  return parsed.success ? { ok: true, request: parsed.data } : { ok: false, errors: { body: bad } };
}
export function readReviewLink(value: string): { ok: true; reviewUrl: string | undefined } | { ok: false; message: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, reviewUrl: undefined };
  const parsed = agentKindConfigSchemas.review_request.shape.reviewUrl.safeParse(trimmed);
  return parsed.success ? { ok: true, reviewUrl: parsed.data } : { ok: false, message: "Enter a full link that starts with https://." };
}
