import {
  BUSINESS_POLICIES_MAX, BUSINESS_POLICY_TEXT_MAX, BUSINESS_POLICY_TITLE_MAX, BUSINESS_SERVICES_MAX,
  BUSINESS_SERVICE_NAME_MAX, BUSINESS_TONE_MAX, COUNTRY_CODES, WEEKDAYS,
  type BusinessHours, type BusinessPolicyInput, type BusinessProfile, type BusinessProfileChanges,
  type FactMark, type MarkedFact, type PostalAddress, type Weekday,
} from "@zs/contracts";
import { normalizePhone } from "./api/types";

export interface DayHours { isOpen: boolean; open: string; close: string }
export interface PolicyDraft { title: string; text: string }
export interface BusinessForm {
  displayName: string; legalName: string; phone: string; timeZone: string; currency: string;
  line1: string; line2: string; city: string; region: string; postalCode: string; country: string;
  description: string; services: string; hours: Record<Weekday, DayHours>; tone: string; policies: PolicyDraft[];
}
export type BusinessField = keyof BusinessForm;
export type BusinessTextField = Exclude<BusinessField, "hours" | "policies">;
export type BusinessFormErrors = Partial<Record<BusinessField, string>>;
type BusinessRead = { ok: true; changes: BusinessProfileChanges } | { ok: false; errors: BusinessFormErrors };

const ADDRESS_FIELDS = ["line1", "line2", "city", "region", "postalCode", "country"] as const;
const DIRECT_FIELDS = new Set<string>([
  "displayName", "legalName", "timeZone", "currency", "description", "services", "hours", "tone", "policies",
]);
const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/, CLOSED: DayHours = { isOpen: false, open: "", close: "" };
const len = (s: string) => [...s].length;
const uniqueLower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length;

const BUSINESS_MESSAGES = {
  displayName: "Enter your business name, up to 120 characters.", legalName: "A legal name can be up to 200 characters.",
  phone: "Enter a phone number with country code, like +1 212 555 0142.", timeZone: "Choose a time zone from the list.",
  currency: "Choose a supported currency.", line1: "Enter the street address.", city: "Enter the city.",
  country: "Choose the country.", tooLong: "Keep this under 120 characters.", description: "A description can be up to 2000 characters.",
  services: `List up to ${BUSINESS_SERVICES_MAX} services, one per line, each up to ${BUSINESS_SERVICE_NAME_MAX} characters, none twice.`,
  hours: "Give each open day an opening time and a later closing time.",
  tone: `A tone of voice note can be up to ${BUSINESS_TONE_MAX} characters.`,
  policies: `Give each policy a title (one line, up to ${BUSINESS_POLICY_TITLE_MAX} characters) ` +
    `and its text (up to ${BUSINESS_POLICY_TEXT_MAX}). Up to ${BUSINESS_POLICIES_MAX} policies, each title once.`,
} as const;
export const WEEKDAY_NAMES: Record<Weekday, string> = {
  mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday",
};
// <input type="time"> cannot show 24:00, so midnight closing maps between 00:00 and 24:00.
const swapClose = (c: string, from: string, to: string) => (c === from ? to : c);
const mapDays = (fn: (d: Weekday) => DayHours) => Object.fromEntries(WEEKDAYS.map((d) => [d, fn(d)])) as Record<Weekday, DayHours>;

/** The typed times in the stored shape, not checked yet. */
export const hoursInput = (form: Record<Weekday, DayHours>) => Object.fromEntries(WEEKDAYS.map((d) =>
  [d, form[d].isOpen ? { open: form[d].open, close: swapClose(form[d].close, "00:00", "24:00") } : null])) as BusinessHours;

function hoursOf(form: Record<Weekday, DayHours>): { ok: true; hours: BusinessHours | null } | { ok: false } {
  const hours = hoursInput(form);
  for (const day of WEEKDAYS) {
    const t = hours[day];
    if (t && (!CLOCK.test(t.open) || !(CLOCK.test(t.close) || t.close === "24:00") || t.open >= t.close)) return { ok: false };
  }
  return { ok: true, hours: WEEKDAYS.some((d) => hours[d] !== null) ? hours : null };
}
const sameHours = (a: BusinessHours | null, b: BusinessHours | null) => !a || !b ? a === b
  : WEEKDAYS.every((d) => (!a[d] || !b[d] ? a[d] === b[d] : a[d]!.open === b[d]!.open && a[d]!.close === b[d]!.close));

function policiesOf(drafts: PolicyDraft[]): BusinessPolicyInput[] | null {
  const ps = drafts.map((d) => ({ title: d.title.trim(), text: d.text.trim() })).filter((p) => p.title || p.text);
  const ok = ps.length <= BUSINESS_POLICIES_MAX && uniqueLower(ps.map((p) => p.title)) && ps.every((p) =>
    p.title && p.text && len(p.title) <= BUSINESS_POLICY_TITLE_MAX && !/[\u0000-\u001f\u007f]/.test(p.title)
    && len(p.text) <= BUSINESS_POLICY_TEXT_MAX);
  return ok ? ps : null;
}
export function factProvenance(
  profile: BusinessProfile, fact: MarkedFact,
): { known: false } | { known: true; mark: Pick<FactMark, "setBy" | "setAt"> | null } {
  const value = fact === "services" || fact === "policies" ? (profile[fact].length > 0 ? profile[fact] : null) : profile[fact];
  if (value === null || value === "") return { known: false };
  const newest = fact === "policies" ? [...profile.policies].sort((a, b) => b.setAt.localeCompare(a.setAt))[0] : undefined;
  const mark = profile.factMarks[fact] ?? newest;
  return { known: true, mark: mark ? { setBy: mark.setBy, setAt: mark.setAt } : null };
}
export const normalizedForm = (form: BusinessForm): BusinessForm => ({
  ...form,
  hours: mapDays((d) => (form.hours[d].isOpen ? { isOpen: true, open: form.hours[d].open, close: form.hours[d].close } : CLOSED)),
  policies: form.policies.filter((p) => p.title.trim() || p.text.trim()),
});
export function toBusinessForm(profile: BusinessProfile): BusinessForm {
  const a = profile.postalAddress;
  return {
    displayName: profile.displayName, legalName: profile.legalName ?? "", phone: profile.phoneE164 ?? "",
    timeZone: profile.timeZone ?? "", currency: profile.currency,
    line1: a?.line1 ?? "", line2: a?.line2 ?? "", city: a?.city ?? "",
    region: a?.region ?? "", postalCode: a?.postalCode ?? "", country: a?.country ?? "",
    description: profile.description ?? "", services: profile.services.join("\n"),
    hours: mapDays((d) => {
      const t = profile.hours?.[d]; return t ? { isOpen: true, open: t.open, close: swapClose(t.close, "24:00", "00:00") } : CLOSED;
    }),
    tone: profile.tone ?? "", policies: profile.policies.map(({ title, text }) => ({ title, text })),
  };
}
/** One per line. A tab inside a line, like from a spreadsheet, becomes a space. */
export const parseServices = (text: string) => text.split(/\r?\n/).map((line) => line.replace(/\p{Cc}+/gu, " ").trim()).filter(Boolean);
const servicesValid = (names: string[]) =>
  names.length <= BUSINESS_SERVICES_MAX && names.every((n) => len(n) <= BUSINESS_SERVICE_NAME_MAX) && uniqueLower(names);

function addressOf(form: BusinessForm): { address: PostalAddress | null; errors: BusinessFormErrors } {
  const v = Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, form[f].trim()])) as Record<(typeof ADDRESS_FIELDS)[number], string>;
  if (ADDRESS_FIELDS.every((f) => !v[f])) return { address: null, errors: {} };
  const errors: BusinessFormErrors = {};
  for (const f of ["line1", "city", "country"] as const) if (!v[f]) errors[f] = BUSINESS_MESSAGES[f];
  for (const f of ["line1", "line2", "city", "region", "postalCode"] as const) if (len(v[f]) > 120) errors[f] = BUSINESS_MESSAGES.tooLong;
  if (Object.keys(errors).length > 0) return { address: null, errors };
  return {
    errors,
    address: {
      line1: v.line1, city: v.city, country: v.country,
      ...(v.line2 ? { line2: v.line2 } : {}), ...(v.region ? { region: v.region } : {}),
      ...(v.postalCode ? { postalCode: v.postalCode } : {}),
    },
  };
}
const sameAddress = (a: PostalAddress | null, b: PostalAddress | null) =>
  !a || !b ? a === b : ADDRESS_FIELDS.every((f) => (a[f] ?? "") === (b[f] ?? ""));

export function readBusinessForm(profile: BusinessProfile & { factsUnavailable?: true }, form: BusinessForm): BusinessRead {
  const errors: BusinessFormErrors = {}, changes: BusinessProfileChanges = {};
  const optText = (key: "legalName" | "description" | "tone", max: number) => {
    const val = form[key].trim();
    if (len(val) > max) errors[key] = BUSINESS_MESSAGES[key];
    else if (val !== (profile[key] ?? "")) changes[key] = val === "" ? null : val;
  };
  const displayName = form.displayName.trim();
  if (!displayName || len(displayName) > 120) errors.displayName = BUSINESS_MESSAGES.displayName;
  else if (displayName !== profile.displayName) changes.displayName = displayName;
  optText("legalName", 200);
  const typedPhone = form.phone.trim(), phone = typedPhone === "" ? "" : normalizePhone(typedPhone);
  if (typedPhone !== "" && !/^\+[0-9]{8,15}$/.test(phone)) errors.phone = BUSINESS_MESSAGES.phone;
  else if (phone !== (profile.phoneE164 ?? "")) changes.phoneE164 = phone === "" ? null : phone;
  if (form.timeZone !== (profile.timeZone ?? "")) changes.timeZone = form.timeZone === "" ? null : form.timeZone;
  if (form.currency !== profile.currency) changes.currency = form.currency;
  optText("description", 2000);
  const services = parseServices(form.services);
  if (!servicesValid(services)) errors.services = BUSINESS_MESSAGES.services;
  else if (services.join("\n") !== profile.services.join("\n")) changes.services = services;
  // Send company facts only when this client could read them so saves never wipe unseen facts.
  if (!profile.factsUnavailable) {
    const hours = hoursOf(form.hours);
    if (!hours.ok) errors.hours = BUSINESS_MESSAGES.hours;
    else if (!sameHours(hours.hours, profile.hours)) changes.hours = hours.hours;
    optText("tone", BUSINESS_TONE_MAX);
    const policies = policiesOf(form.policies);
    if (!policies) errors.policies = BUSINESS_MESSAGES.policies;
    else if (policies.length !== profile.policies.length
      || policies.some((p, i) => p.title !== profile.policies[i]!.title || p.text !== profile.policies[i]!.text))
      changes.policies = policies;
  }
  const { address, errors: addrErrs } = addressOf(form);
  Object.assign(errors, addrErrs);
  if (Object.keys(addrErrs).length === 0 && !sameAddress(address, profile.postalAddress)) changes.postalAddress = address;
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, changes };
}
const FIELD_MESSAGES: Partial<Record<BusinessField, string>> = BUSINESS_MESSAGES;
export const serverFieldMessage = (field: BusinessField) => FIELD_MESSAGES[field] ?? BUSINESS_MESSAGES.tooLong;
export function fieldFromIssuePath(path: string): BusinessField | null {
  const [root, key, inner] = path.split(".");
  if (root !== "changes" || !key) return null;
  if (key === "phoneE164") return "phone";
  if (key === "postalAddress") return (ADDRESS_FIELDS as readonly string[]).includes(inner ?? "") ? (inner as BusinessField) : "line1";
  return DIRECT_FIELDS.has(key) ? (key as BusinessField) : null;
}
/** Keep stored facts when merging a draft started while facts were unreadable. */
export const draftForm = (draft: { form: BusinessForm; factsLocked: boolean } | null, saved: BusinessForm, factsLocked: boolean) =>
  !draft ? saved : draft.factsLocked && !factsLocked ? { ...draft.form, hours: saved.hours, tone: saved.tone, policies: saved.policies }
    : draft.form;
export const newerProfile = <T extends BusinessProfile & { factsUnavailable?: true }>(cached: T | undefined, incoming: T): T =>
  !cached ? incoming : cached.revision !== incoming.revision ? (cached.revision > incoming.revision ? cached : incoming)
    : incoming.factsUnavailable && !cached.factsUnavailable ? cached : incoming;
export function countryChoices(): { code: string; name: string }[] {
  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames(["en"], { type: "region" }); } catch { names = null; }
  return COUNTRY_CODES.map((code) => ({ code, name: names?.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name));
}
