"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  ACTIVE_CURRENCIES, BUSINESS_POLICIES_MAX, WEEKDAYS, currencyLabel,
  type BusinessProfile, type UpdateBusinessProfileRequest, type Weekday,
} from "@zs/contracts";
import type { BusinessProfileView } from "@/lib/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { isApiError, isSettingsChanged } from "@/lib/api";
import { useApi, useApiRuntime } from "@/lib/api/react";
import { timeZoneChoices, zoneName } from "@/lib/agents";
import {
  WEEKDAY_NAMES, countryChoices, draftForm, factProvenance, fieldFromIssuePath, newerProfile,
  normalizedForm, readBusinessForm, serverFieldMessage, toBusinessForm,
  type BusinessField, type BusinessForm, type BusinessFormErrors, type BusinessTextField, type DayHours,
} from "@/lib/business-profile";
import { useBusinessProfile, useKeys } from "@/lib/queries";
import { MANAGE_BUSINESS, useCan, useIdentity, useSession } from "@/lib/session";
import { singleFlight } from "@/lib/single-flight";
import { setTheme, type Theme, useTheme } from "@/lib/theme";
import { useIntentMutation } from "./shared";

const THEME_OPTIONS = [
  { value: "light", label: "Light" }, { value: "dark", label: "Dark" }, { value: "system", label: "Match device" },
] as const satisfies readonly { value: Theme; label: string }[];

export const STALE_BUSINESS_MESSAGE =
  "Someone else saved the business details while you were editing. The latest details are loaded below. Check them and save again.";
export const BUSINESS_OWNER_ONLY = "Only an owner can change business details.";
export const BUSINESS_NOT_AVAILABLE = "Profile not available yet. This form turns on when the server is updated.";
export const BUSINESS_UNCHANGED = "Nothing to save yet. Change a detail first.";
export const BUSINESS_SAVED = "Business details saved.";
export const BUSINESS_DEMO_SAVED = "Saved in this demo only. It is sample data and resets when you reload the page.";
export const FACT_NOT_SET = "Not set. Agents say this is not known and do not guess.";
export const FACT_SET_UNRECORDED = "Set before who set it was recorded.";
export const FACTS_UNAVAILABLE = "Can't be shown or changed until the server is updated. Agents treat it as not known.";
export const BUSINESS_DEMO_NOTE = "This is sample data. Saving works here, but nothing is stored: it resets when you reload the page.";

const FIELD_IDS: Record<BusinessField, string> = {
  displayName: "biz-name", legalName: "biz-legal", phone: "biz-phone", timeZone: "biz-zone",
  currency: "biz-currency", line1: "biz-line1", line2: "biz-line2", city: "biz-city",
  region: "biz-region", postalCode: "biz-postal", country: "biz-country",
  description: "biz-description", services: "biz-services", hours: "biz-hours", tone: "biz-tone", policies: "biz-policies",
};
const HOURS_HINT =
  "Turn on the days you open and give each one its times. Days left off are saved as closed. " +
  "To close at midnight, set the closing time to 00:00 (12:00 AM). With every day off, the hours are not set.";
const TONE_HINT =
  "How agents should sound when they write for you, like Warm and plain, no exclamation marks. " +
  "Agents read this, so leave customer details out.";
const POLICIES_HINT =
  `Rules customers ask about, like cancellation, refunds or deposits. Up to ${BUSINESS_POLICIES_MAX}. ` +
  "Agents read these, so leave customer details out.";
const TWO_COL = "grid grid-cols-1 gap-4 sm:grid-cols-2";

const sameForm = (a: BusinessForm, b: BusinessForm) => {
  const [l, r] = [normalizedForm(a), normalizedForm(b)];
  return (Object.keys(l) as BusinessField[]).every((f) => JSON.stringify(l[f]) === JSON.stringify(r[f]));
};
const ownerSetText = (setAt: string) => {
  const d = new Date(setAt);
  const opts = { day: "numeric", month: "short", year: "numeric" } as const;
  const label = Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, opts);
  return label ? `Set by an owner on ${label}.` : "Set by an owner.";
};
function provenanceLine(profile: BusinessProfileView, fact: "hours" | "tone" | "policies"): string {
  if (profile.factsUnavailable) return FACTS_UNAVAILABLE;
  const r = factProvenance(profile, fact);
  return !r.known ? FACT_NOT_SET : r.mark ? ownerSetText(r.mark.setAt) : FACT_SET_UNRECORDED;
}
function serverErrors(error: unknown): BusinessFormErrors | null {
  if (!isApiError(error, "validation")) return null;
  const errs: BusinessFormErrors = {};
  for (const issue of Array.isArray(error.details.issues) ? error.details.issues : []) {
    const p = (issue as { path?: unknown } | null)?.path;
    const f = typeof p === "string" ? fieldFromIssuePath(p) : null;
    if (f) errs[f] = serverFieldMessage(f);
  }
  return Object.keys(errs).length > 0 ? errs : null;
}

export function SettingsView() {
  const theme = useTheme();
  return (
    <>
      <PageHeader title="Settings" description="Business details and how the hub looks." />
      <div className="tray grid max-w-3xl gap-1.5 lg:gap-2">
        <Card aria-labelledby="appearance-title">
          <CardHeader><div>
            <CardTitle id="appearance-title">Appearance</CardTitle>
            <p className="text-sm text-muted">Saved on this device. Match device follows your phone or computer.</p>
          </div></CardHeader>
          <Segmented label="Theme" value={theme} options={THEME_OPTIONS} onChange={setTheme} />
        </Card>
        <BusinessCard />
      </div>
    </>
  );
}

function BusinessCard() {
  const profile = useBusinessProfile();
  const identity = useIdentity();
  const owner = useCan(MANAGE_BUSINESS);
  const empty: BusinessProfile = {
    displayName: identity?.businessName ?? "", legalName: null, phoneE164: null, timeZone: null, currency: "",
    postalAddress: null, description: null, services: [], hours: null, tone: null, policies: [], factMarks: {},
    revision: 1, updatedAt: "",
  };
  const body: ReactNode = profile.isPending ? <LoadingRows rows={3} label="Loading business details" />
    : profile.isError && isApiError(profile.error, "not_found")
      ? <BusinessFormBody profile={empty} reload={async () => undefined} lockedReason={BUSINESS_NOT_AVAILABLE} />
    : profile.isError ? <ErrorNote error={profile.error} retry={() => void profile.refetch()} />
    : <BusinessFormBody profile={profile.data} reload={async () => { await profile.refetch(); }}
        lockedReason={owner ? null : BUSINESS_OWNER_ONLY} />;
  return (
    <Card aria-labelledby="business-title">
      <CardHeader><CardTitle id="business-title">Business</CardTitle></CardHeader>{body}
    </Card>
  );
}

function BusinessFormBody({ profile, reload, lockedReason }: {
  profile: BusinessProfileView; reload: () => Promise<void>; lockedReason: string | null;
}) {
  const api = useApi();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const toast = useToast();
  const { setBusinessName } = useSession();
  const demo = useApiRuntime().mode === "demo";
  const [draft, setDraft] = useState<{ revision: number; form: BusinessForm; factsLocked: boolean } | null>(null);
  const [errors, setErrors] = useState<BusinessFormErrors>({});
  const [stale, setStale] = useState(false);
  const [saveOnce] = useState(singleFlight);

  const saved = useMemo(() => toBusinessForm(profile), [profile]);
  const factsLocked = profile.factsUnavailable === true;
  const form = draftForm(draft, saved, factsLocked);
  const revision = draft?.revision ?? profile.revision;
  const dirty = !sameForm(form, saved);
  const zones = useMemo(() => timeZoneChoices(form.timeZone).filter(Boolean), [form.timeZone]);
  const countries = useMemo(() => countryChoices(), []);
  const locked = lockedReason !== null;
  const edit = (patch: Partial<BusinessForm>) => setDraft({ revision, form: { ...form, ...patch }, factsLocked });
  const editDay = (day: Weekday, patch: Partial<DayHours>) =>
    edit({ hours: { ...form.hours, [day]: { ...form.hours[day], ...patch } } });
  const editPolicy = (i: number, patch: Partial<BusinessForm["policies"][number]>) =>
    edit({ policies: form.policies.map((p, at) => (at === i ? { ...p, ...patch } : p)) });

  const save = useIntentMutation<UpdateBusinessProfileRequest, BusinessProfile>({
    run: (input, opt) => api.updateBusiness(input, opt), invalidate: () => [],
    onMutate: () => qc.cancelQueries({ queryKey: keys.business }),
    onSuccess: (next) => {
      const latest = newerProfile(qc.getQueryData<BusinessProfileView>(keys.business), next);
      qc.setQueryData(keys.business, latest);
      setBusinessName(latest.displayName);
      setDraft(null); setErrors({});
      toast(demo ? BUSINESS_DEMO_SAVED : BUSINESS_SAVED);
    },
    onError: async (error) => {
      if (isSettingsChanged(error)) { setStale(true); await reload(); setDraft(null); return; }
      const fields = serverErrors(error);
      if (fields) setErrors(fields);
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const read = readBusinessForm(profile, form);
    if (!read.ok) {
      setErrors(read.errors);
      const first = (Object.keys(FIELD_IDS) as BusinessField[]).find((f) => read.errors[f]);
      if (first) document.getElementById(FIELD_IDS[first])?.focus();
      return;
    }
    setErrors({}); setStale(false);
    if (Object.keys(read.changes).length > 0) saveOnce(() => save.mutateAsync({ expectedRevision: revision, changes: read.changes }));
  };

  const described = (f: BusinessField, hint: boolean) =>
    [errors[f] ? `${FIELD_IDS[f]}-error` : null, hint ? `${FIELD_IDS[f]}-hint` : null].filter(Boolean).join(" ") || undefined;
  const fProps = (f: BusinessField, hint = false) => ({
    id: FIELD_IDS[f], "aria-invalid": errors[f] ? (true as const) : undefined, "aria-describedby": described(f, hint),
  });
  const note = (f: BusinessField, hint?: string) => (
    <>
      {errors[f] ? <p id={`${FIELD_IDS[f]}-error`} className="mt-1 text-xs text-danger">{errors[f]}</p> : null}
      {hint ? <p id={`${FIELD_IDS[f]}-hint`} className="mt-1 text-xs text-meta">{hint}</p> : null}
    </>
  );
  const prov = (fact: "hours" | "tone" | "policies") => (
    <p data-testid={`provenance-${fact}`} className="mt-1 text-xs text-meta">{provenanceLine(profile, fact)}</p>
  );
  const wrap = (f: BusinessTextField, label: string, control: ReactNode, hint?: string, extra?: ReactNode) => (
    <div><Label htmlFor={FIELD_IDS[f]}>{label}</Label>{control}{note(f, hint)}{extra}</div>
  );
  const text = (f: BusinessTextField, label: string, extra: { hint?: string; type?: string; autoComplete?: string } = {}) =>
    wrap(f, label, <Input {...fProps(f, Boolean(extra.hint))} type={extra.type ?? "text"} autoComplete={extra.autoComplete}
      value={form[f]} onChange={(e) => edit({ [f]: e.target.value })} />, extra.hint);
  const area = (f: BusinessTextField, label: string, rows: number, hint: string, extra?: { disabled?: boolean; fact?: "tone" }) =>
    wrap(f, label, <Textarea {...fProps(f, true)} rows={rows} disabled={extra?.disabled} value={form[f]}
      onChange={(e) => edit({ [f]: e.target.value })} />, hint, extra?.fact ? prov(extra.fact) : null);
  const select = (f: BusinessTextField, label: string, opts: { value: string; label: string }[], empty: string | null, hint?: string) =>
    wrap(f, label, <Select {...fProps(f, Boolean(hint))} className="w-full" value={form[f]} onChange={(e) => edit({ [f]: e.target.value })}>
      {empty !== null ? <option value="">{empty}</option> : null}
      {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </Select>, hint);

  return (
    <form className="space-y-4" onSubmit={submit} noValidate aria-labelledby="business-title">
      {stale ? (
        <p role="alert" data-testid="business-stale" className="rounded-md bg-warn-tint p-3 text-sm text-fg-2">
          {STALE_BUSINESS_MESSAGE}
        </p>
      ) : null}
      <fieldset disabled={locked || save.isPending} className="space-y-4">
        {text("displayName", "Business name", { hint: "Shown in the header and the account menu." })}
        {text("legalName", "Legal name", { hint: "The registered name, if it differs. Leave empty if not." })}
        {area("description", "Description", 4, "What the business does, in a few sentences. Leave empty if not.")}
        {area("services", "Services", 4, "One service per line, like Bridal consultation.")}
        <fieldset id={FIELD_IDS.hours} tabIndex={-1} disabled={factsLocked} className="space-y-2"
          aria-describedby={described("hours", true)}>
          <legend className="mb-1.5 text-sm font-semibold text-fg-2">Opening hours</legend>
          {WEEKDAYS.map((day) => {
            const entry = form.hours[day];
            const name = WEEKDAY_NAMES[day];
            return (
              <div key={day} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2" data-testid={`hours-${day}`}>
                <div className="flex w-36 items-center gap-1">
                  <Switch id={`biz-hours-${day}`} aria-label={`Open on ${name}`} checked={entry.isOpen}
                    onCheckedChange={(isOpen) => editDay(day, isOpen ? { isOpen } : { isOpen, open: "", close: "" })} />
                  <label htmlFor={`biz-hours-${day}`} className="text-sm text-fg">{name}</label>
                </div>
                {entry.isOpen ? (
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Input type="time" aria-label={`${name} opens`} aria-invalid={errors.hours ? true : undefined}
                      className="min-w-0 flex-1" value={entry.open} onChange={(e) => editDay(day, { open: e.target.value })} />
                    <span className="text-sm text-meta" aria-hidden>to</span>
                    <Input type="time" aria-label={`${name} closes`} aria-invalid={errors.hours ? true : undefined}
                      className="min-w-0 flex-1" value={entry.close} onChange={(e) => editDay(day, { close: e.target.value })} />
                  </div>
                ) : <span className="text-sm text-meta">Closed</span>}
              </div>
            );
          })}
          {note("hours", HOURS_HINT)}{prov("hours")}
        </fieldset>
        {area("tone", "Tone of voice", 3, TONE_HINT, { disabled: factsLocked, fact: "tone" })}
        <fieldset id={FIELD_IDS.policies} tabIndex={-1} disabled={factsLocked} className="space-y-3"
          aria-describedby={described("policies", true)}>
          <legend className="mb-1.5 text-sm font-semibold text-fg-2">Policies</legend>
          {form.policies.map((policy, i) => {
            const match = factsLocked ? undefined
              : profile.policies.find((p) => p.title === policy.title.trim() && p.text === policy.text.trim());
            return (
              <div key={i} className="space-y-2 rounded-md bg-inset p-3" data-testid="policy-row">
                <div>
                  <Label htmlFor={`biz-policy-title-${i}`}>Title</Label>
                  <Input id={`biz-policy-title-${i}`} aria-invalid={errors.policies ? true : undefined} value={policy.title}
                    placeholder="Cancellation" onChange={(e) => editPolicy(i, { title: e.target.value })} />
                </div>
                <div>
                  <Label htmlFor={`biz-policy-text-${i}`}>Policy</Label>
                  <Textarea id={`biz-policy-text-${i}`} aria-invalid={errors.policies ? true : undefined} rows={3}
                    value={policy.text} onChange={(e) => editPolicy(i, { text: e.target.value })} />
                </div>
                {match ? <p className="text-xs text-meta">{ownerSetText(match.setAt)}</p> : null}
                <Button variant="ghost" aria-label={`Remove ${policy.title.trim() || "this policy"}`}
                  onClick={() => edit({ policies: form.policies.filter((_, at) => at !== i) })}>Remove</Button>
              </div>
            );
          })}
          <Button variant="secondary" disabled={form.policies.length >= BUSINESS_POLICIES_MAX}
            onClick={() => edit({ policies: [...form.policies, { title: "", text: "" }] })}>Add a policy</Button>
          {note("policies", POLICIES_HINT)}{prov("policies")}
        </fieldset>
        <div className={TWO_COL}>
          {text("phone", "Business phone", { type: "tel", autoComplete: "tel", hint: "With country code, like +1 212 555 0142." })}
          {select("timeZone", "Time zone", zones.map((z) => ({ value: z, label: zoneName(z) })), "Not set")}
        </div>
        {select("currency", "Currency", ACTIVE_CURRENCIES.map((c) => ({ value: c.code, label: currencyLabel(c.code) })),
          form.currency === "" ? "Not available" : null, "New deals start in this currency. Saved amounts do not change.")}
        <fieldset className="space-y-4">
          <legend className="text-sm font-semibold text-fg-2">Address</legend>
          {text("line1", "Street address", { autoComplete: "address-line1" })}
          {text("line2", "Apartment, suite or unit", { autoComplete: "address-line2" })}
          <div className={TWO_COL}>
            {text("city", "City", { autoComplete: "address-level2" })}
            {text("region", "State or region", { autoComplete: "address-level1" })}
          </div>
          <div className={TWO_COL}>
            {text("postalCode", "Postal code", { autoComplete: "postal-code" })}
            {select("country", "Country", countries.map((c) => ({ value: c.code, label: c.name })), "Not set")}
          </div>
        </fieldset>
      </fieldset>
      {Object.keys(errors).length > 0 ? <p role="alert" className="text-sm text-danger">Some details need another look.</p> : null}
      {save.isError && !isSettingsChanged(save.error) && !serverErrors(save.error) ? <ErrorNote error={save.error} /> : null}
      <div className="space-y-2">
        <Button type="submit" disabled={locked || !dirty || save.isPending} aria-busy={save.isPending}
          aria-describedby={locked ? "business-locked" : !dirty ? "business-unchanged" : undefined}>Save changes</Button>
        {locked ? <DisabledReason id="business-locked">{lockedReason}</DisabledReason> : null}
        {!locked && !dirty ? <DisabledReason id="business-unchanged">{BUSINESS_UNCHANGED}</DisabledReason> : null}
        {demo && !locked ? <DisabledReason id="business-demo-note">{BUSINESS_DEMO_NOTE}</DisabledReason> : null}
      </div>
    </form>
  );
}
