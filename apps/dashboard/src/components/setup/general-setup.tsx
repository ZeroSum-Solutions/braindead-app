"use client";

import { ArrowLeft, ArrowRight } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import { weeklyFromHours, type IndustryTemplatePreview, type Weekday } from "@zs/contracts";
import { OpeningHoursRows } from "@/components/account/opening-hours";
import { ActionButton, FactList } from "@/components/account/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { timeZoneChoices, zoneName } from "@/lib/agents";
import { isSettingsChanged } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import type { BusinessProfileView } from "@/lib/api/types";
import type { DayHours } from "@/lib/business-profile";
import { browserZone, useBusinessProfile, useKeys } from "@/lib/queries";
import {
  readable, readSetupForm, savedInstead, SETUP_FIELDS, toSetupForm, type GeneralRequest, type SetupField, type SetupForm, type SetupFormRead,
} from "@/lib/setup-facts";
import { isOtherCompany } from "@/lib/session";
import { useSetupSteps } from "./setup-steps";
import { hoursNodes, PreviewCard, TemplatePreview } from "./template-preview";
import { useApplyTemplate } from "./use-apply-template";

/** What the last attempt told. It is kept with the draft, so another step or another page does not lose it. */
const NEWS = {
  changed: "The business details were saved again since you started. Nothing is set up yet, and what you typed is kept. " +
    "Where the saved value is different, it is shown under the field. Check them, then confirm again.",
  unread: "The business details were saved again since you started, and we couldn't load them. Nothing is set up yet. Try again.",
  hidden: "The business details were saved again since you started, and this page can't show all of them. Nothing is set up yet. " +
    "Reload the page to start again from the saved details.",
  unsure: "We don't know if your business was set up, because the connection dropped. Confirm again or reload the page to find out.",
  done: "This business is set up. Reload the page to see it.",
} as const;
type News = keyof typeof NEWS;
const LEAD = "This is what your business gets. Check it, then press the button at the end.";
/** What this setup must not replace: details the owner has not seen (business-profile.md BP-10). */
export const DETAILS_NOT_READ = "This page can't show all of your saved business details, and setup would replace them. " +
  "Reload the page. If that does not help, the app needs an update first.";
const HINTS: Record<SetupField, string> = {
  displayName: "Customers see this name.",
  description: "One or two sentences, like We tune and repair pianos at home.",
  services: "One per line, like Piano tuning.",
  hours: "Customers can book in these hours. A day you turn on starts with the times you typed last. " +
    "To close at midnight, set the closing time to 00:00 (12:00 AM).",
  timeZone: "Your hours and appointments use this zone.",
};
const fieldId = (f: SetupField) => `setup-${f}`;

export interface SetupDraft {
  /** The profile this form was checked against. A later background read must not raise the revision that gets confirmed. */
  readonly base: BusinessProfileView; readonly form: SetupForm;
  /** The times typed last, for the next day that is turned on. */
  readonly times: { open: string; close: string };
  readonly news: News | null;
  /** What the confirm step shows and sends. An edit drops it. */
  readonly checked: GeneralRequest | null;
}

type SetDraft = (next: SetupDraft | ((now: SetupDraft | undefined) => SetupDraft | undefined)) => void;
/**
 * What the owner typed. It lives in the tenant's query cache, so it outlives the page and sign-out clears it.
 * React state repeats it, because the cache tells its readers a moment later and that would move the caret.
 */
export function useSetupDraft(): [SetupDraft | null, SetDraft] {
  const qc = useQueryClient(), key = useKeys().keys.setupDraft, read = () => qc.getQueryData<SetupDraft>(key) ?? null;
  const [draft, show] = useState(read);
  // A form that was closed can still get an answer that changes the draft (`onEnd`).
  useEffect(() => qc.getQueryCache().subscribe(() => show(read())));
  return [draft, (next) => {
    qc.setQueryDefaults(key, { gcTime: Infinity });
    qc.setQueryData<SetupDraft>(key, next);
    show(read());
  }];
}

/** The one-screen setup for any business outside the four industries (IT-7, IT-12). */
export function GeneralSetup({ template, draft, onDraft, onBack }: {
  template: IndustryTemplatePreview; draft: SetupDraft | null; onDraft: SetDraft; onBack: () => void;
}) {
  const [profile, api, qc, { keys }] = [useBusinessProfile(), useApi(), useQueryClient(), useKeys()];
  const saved = readable(profile.data);
  const untouched = useMemo<SetupDraft | null>(() => (saved ? { base: saved, form: toSetupForm(saved, browserZone()),
    times: { open: "", close: "" }, news: null, checked: null } : null), [saved]);
  const shown = draft ?? untouched;
  /** Asks the server itself: `profile.refetch` gives the old details back when the page closes, and waits for a signal. */
  const reload = async () => {
    try { return await api.getBusiness(); } catch { return undefined; } finally { void qc.invalidateQueries({ queryKey: keys.business }); }
  };
  if (shown) return <DetailsFlow template={template} draft={shown} onDraft={onDraft} reload={reload} onBack={onBack} />;
  return (
    <>
      <BackButton label="All templates" onClick={onBack} />
      <PageHeader title={template.label} />
      {profile.data ? <ErrorNote error={null} message={DETAILS_NOT_READ} reload />
        : profile.isError ? <ErrorNote error={profile.error} retry={() => void profile.refetch()} />
        : <LoadingRows rows={4} label="Loading business details" />}
    </>
  );
}

const BackButton = ({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) => (
  <Button variant="ghost" className="-ml-2 mb-3" onClick={onClick} disabled={disabled}><ArrowLeft aria-hidden />{label}</Button>
);

function DetailsFlow({ template, draft, onDraft, reload, onBack }: {
  template: IndustryTemplatePreview; draft: SetupDraft; onDraft: SetDraft;
  reload: () => Promise<BusinessProfileView | undefined>; onBack: () => void;
}) {
  const { base, form, checked } = draft, steps = useSetupSteps();
  const [heading, notice] = [useRef<HTMLHeadingElement>(null), useRef<HTMLDivElement>(null)];
  const { back } = steps;
  const apply = useApplyTemplate(template, async (end) => {
    const read = end === "stale" ? await reload() : undefined, latest = readable(read);
    onDraft((now) => now && (latest ? { ...now, base: latest, news: "changed", checked: null } // Signing out empties it.
      : { ...now, news: end !== "stale" ? end : read ? "hidden" : "unread" }));
  });
  // Home opens after a setup that went through. Until then the button stays busy.
  const leaving = apply.data?.replayed === false, busy = apply.isPending || leaving, news = busy ? null : draft.news;
  // The phone's Back can leave the confirm step while the answer is on its way. Then the step stays until it arrives.
  const confirming = checked !== null && (steps.confirming || apply.saving || leaving);
  // Nothing to confirm: the details changed elsewhere, the page was reloaded, or Forward came after an edit.
  const nothing = steps.confirming && checked === null;
  useEffect(() => { if (nothing) back(template.id); }, [nothing, back, template.id]);
  const failed = apply.isError && !isSettingsChanged(apply.error) ? <ErrorNote error={apply.error} reload={isOtherCompany(apply.error)} /> : null;
  useEffect(() => heading.current?.focus(), [confirming]);
  // Only when it appears: with an older notice, the confirm step opens at its heading.
  const told = !busy && (news !== null || failed !== null);
  useEffect(() => { if (told) notice.current?.scrollIntoView({ block: "center" }); }, [told]);
  if (!confirming) return (
    <>
      <BackButton label="All templates" onClick={onBack} />
      <DetailsForm draft={draft} onDraft={onDraft} headingRef={heading} noticeRef={notice}
        notice={<>{failed}{news ? <NewsNote news={news} /> : null}</>} saved={news === "changed" ? savedInstead(form, base) : null}
        onChecked={(request) => {
          apply.reset();
          onDraft({ ...draft, checked: request, news: draft.news === "changed" || draft.news === "unread" ? null : draft.news });
          steps.open(template.id, "confirm");
        }} />
    </>
  );
  const { facts, timeZone } = checked, weekly = weeklyFromHours(facts.hours);
  const details: [string, ReactNode][] = [
    ["Business name", typed(facts.displayName)], ["What it does", typed(facts.description)],
    ["Services", facts.services.map((name) => <span key={name} className="block wrap-anywhere">{name}</span>)],
    ["Opening hours", hoursNodes(weekly)], ["Time zone", zoneName(timeZone)],
  ];
  return (
    <>
      <BackButton label="Change the details" onClick={() => { apply.reset(); back(template.id); }} disabled={busy} />
      <TemplatePreview template={{ ...template, resource: { ...template.resource, weekly } }} headingRef={heading}
        title="Check and confirm" lead={LEAD} hoursLabel="Bookable hours"
        businessName={facts.displayName}
        first={<PreviewCard id="confirm-details-title" title="Your business details">
          <FactList testId="confirm-details" rows={details} className="divide-y divide-border-soft" />
          <p className="mt-3 text-xs text-meta">
            These replace what Settings holds. If you change your opening hours in Settings later, the bookable hours stay as they are here.
          </p>
          {facts.displayName === base.displayName ? null : (
            <p className="mt-2 text-xs text-meta">If a booking page is live already, customers see the new business name there at once.</p>
          )}
        </PreviewCard>} />
      <div className="mt-4 space-y-4">
        <div ref={notice} className="space-y-3 empty:hidden">{failed}{news ? <NewsNote news={news} /> : null}</div>
        {news === "done" || news === "hidden" ? null
          : <ActionButton busy={busy} label="Set up my business" busyLabel="Set up my business" onClick={() => apply.mutate(checked)} />}
      </div>
    </>
  );
}

const NewsNote = ({ news }: { news: News }) => (
  <p role="alert" data-testid={`details-${news}`} className="rounded-md bg-warn-tint p-3 text-sm text-fg-2">{NEWS[news]}</p>
);
const typed = (text: string) => <span className="whitespace-pre-line wrap-anywhere">{text}</span>;

function DetailsForm({ draft, onDraft, saved, notice, headingRef, noticeRef, onChecked }: {
  draft: SetupDraft; onDraft: SetDraft; saved: Partial<Record<SetupField, string>> | null; notice: ReactNode;
  headingRef: Ref<HTMLHeadingElement>; noticeRef: Ref<HTMLDivElement>; onChecked: (request: GeneralRequest) => void;
}) {
  const [problem, setProblem] = useState<Extract<SetupFormRead, { ok: false }> | null>(null);
  const { form, times } = draft, zones = useMemo(() => timeZoneChoices(form.timeZone), [form.timeZone]);
  const errors = problem?.errors ?? {};
  const edit = (patch: Partial<SetupForm>, last = times) => onDraft({ ...draft, form: { ...form, ...patch }, times: last, checked: null });
  const editDay = (day: Weekday, next: DayHours) => edit({ hours: { ...form.hours, [day]: next } },
    next.isOpen && form.hours[day].isOpen ? { open: next.open, close: next.close } : times);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = readSetupForm(form, draft.base.revision);
    if (read.ok) { onChecked(read.request); return; }
    setProblem(read);
    document.getElementById(fieldId(SETUP_FIELDS.find((f) => read.errors[f])!))?.focus();
  };
  const described = (f: SetupField) => [errors[f] ? `${fieldId(f)}-error` : "", saved?.[f] ? `${fieldId(f)}-saved` : "",
    `${fieldId(f)}-hint`].filter(Boolean).join(" ");
  const field = (f: SetupField) => ({
    id: fieldId(f), "aria-invalid": errors[f] ? (true as const) : undefined, "aria-describedby": described(f),
  });
  const notes = (f: SetupField) => (
    <>
      {errors[f] ? <p id={`${fieldId(f)}-error`} className="mt-1 text-xs text-danger">{errors[f]}</p> : null}
      {saved?.[f] ? (
        <p id={`${fieldId(f)}-saved`} data-testid={`saved-${f}`} className="mt-1 rounded-sm bg-warn-tint p-2 text-xs text-fg-2">
          Saved now: {typed(saved[f])}
        </p>
      ) : null}
      <p id={`${fieldId(f)}-hint`} className="mt-1 text-xs text-meta">{HINTS[f]}</p>
    </>
  );
  return (
    <>
      <header className="mb-6">
        <h1 ref={headingRef} tabIndex={-1} className="text-2xl leading-tight font-extrabold tracking-display outline-none lg:text-3xl">
          About your business
        </h1>
        <p className="mt-2 text-body text-muted">Give these details once. You check the result before anything is saved.</p>
      </header>
      <div ref={noticeRef} className="space-y-3 not-empty:mb-4">{notice}</div>
      <Card>
        <form className="space-y-4" onSubmit={submit} noValidate>
          <div>
            <Label htmlFor={fieldId("displayName")}>Business name</Label>
            <Input {...field("displayName")} autoComplete="organization" value={form.displayName}
              onChange={(e) => edit({ displayName: e.target.value })} />{notes("displayName")}
          </div>
          <div>
            <Label htmlFor={fieldId("description")}>What it does</Label>
            <Textarea {...field("description")} rows={2} value={form.description}
              onChange={(e) => edit({ description: e.target.value })} />{notes("description")}
          </div>
          <div>
            <Label htmlFor={fieldId("services")}>Services</Label>
            <Textarea {...field("services")} rows={3} value={form.services}
              onChange={(e) => edit({ services: e.target.value })} />{notes("services")}
          </div>
          <fieldset id={fieldId("hours")} tabIndex={-1} aria-describedby={described("hours")} className="space-y-2 outline-none">
            <legend className="mb-1.5 text-sm font-semibold text-fg-2">Opening hours</legend>
            <OpeningHoursRows idPrefix="setup-hours" hours={form.hours} onDay={editDay}
              invalid={(day) => problem?.days.includes(day) ?? false}
              turnedOn={() => times} />
            {notes("hours")}
          </fieldset>
          <div>
            <Label htmlFor={fieldId("timeZone")}>Time zone</Label>
            <Select {...field("timeZone")} className="w-full" value={form.timeZone} onChange={(e) => edit({ timeZone: e.target.value })}>
              {zones.map((zone) => <option key={zone} value={zone}>{zone ? zoneName(zone) : "Choose a time zone"}</option>)}
            </Select>{notes("timeZone")}
          </div>
          {problem ? <p role="alert" className="text-sm text-danger">Some details need another look.</p> : null}
          <Button type="submit">Check the result<ArrowRight aria-hidden /></Button>
        </form>
      </Card>
    </>
  );
}
