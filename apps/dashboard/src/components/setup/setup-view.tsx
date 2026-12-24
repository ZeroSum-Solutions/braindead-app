"use client";

import { ArrowLeft, ArrowRight, ArrowSquareOut, CalendarBlank, Globe, LinkSimple, Robot, UsersThree } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { GENERAL_TEMPLATE_ID, type AppliedSetup, type IndustryTemplatePreview, type SetupRead } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label, Select } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { ActionButton, FactList, invalidateAll, LINK_CLS, useIntentMutation } from "@/components/account/shared";
import { KIND_COPY, timeZoneChoices, zoneName } from "@/lib/agents";
import { useApi } from "@/lib/api/react";
import { browserZone, useBusinessProfile, useCalendarConnections, useKeys, useSetup } from "@/lib/queries";
import { isOtherCompany, MANAGE_BUSINESS, useCan, useSession } from "@/lib/session";
import { calendarConnected, durationLabel, initialZone } from "@/lib/setup";
import { formatDay } from "@/lib/time";
import { GeneralSetup, useSetupDraft } from "./general-setup";
import { useJustOpened, useSetupSteps } from "./setup-steps";
import { connectionsLine, hoursNodes, PreviewCard, SENDING_OFF, TemplatePreview } from "./template-preview";
import { setupKeys, useApplyTemplate } from "./use-apply-template";

export { SENDING_OFF };

export const STAFF_SETUP_DESCRIPTION = "Your owner hasn't finished setup yet. These are the templates they can choose from.";
export const CHOOSE_DESCRIPTION = "Pick the template that fits your business. If none fits, choose General business at the end and enter your own " +
  "details. A template adds a pipeline, a calendar, a booking page and message wording. Your customers, deals and appointments stay as they are.";
export const HOURS_YOU_GIVE = "During the hours you give";
export const OWNER_ONLY_TOGGLE = "Only an owner can take the booking page live or off line.";
export const CALENDAR_CLASH_ADVICE = "Until it is connected, keep the booking page off line, or watch your calendar for clashes yourself.";

const AGENT_ANCHORS = { appointment_reminder: "reminder-title", review_request: "review-title" } as const;
const openId = (id: string) => `template-${id}-open`;
const AREA_LINKS = [
  ["/calendar", CalendarBlank, "Calendar"], ["/customers", UsersThree, "Customers"], ["/account/connections", LinkSimple, "Connections"],
] as const;

export function SetupView() {
  const [setup, owner, qc, { keys }] = [useSetup(), useCan(MANAGE_BUSINESS), useQueryClient(), useKeys()];
  const applied = setup.data ? setup.data.applied !== null : null, before = useRef(applied);
  // The business was set up while this page was open, here or elsewhere: every other page needs what was added.
  useEffect(() => {
    if (before.current === false && applied) { window.scrollTo(0, 0); void invalidateAll(qc, setupKeys(keys)); }
    before.current = applied;
  }, [applied, qc, keys]);
  // A failed refresh keeps the last read, so it never throws away a form the owner is filling in.
  if (!setup.data) return <><PageHeader title="Setup" />{setup.isError
    ? <ErrorNote error={setup.error} retry={() => void setup.refetch()} /> : <LoadingRows rows={4} label="Loading setup" />}</>;
  return setup.data.applied ? <AppliedView setup={setup.data} applied={setup.data.applied} owner={owner} />
    : <Chooser setup={setup.data} owner={owner} />;
}

function Chooser(props: { setup: SetupRead; owner: boolean }) {
  const steps = useSetupSteps(), justOpened = useJustOpened(`${steps.template} ${steps.confirming}`);
  return <div className={justOpened ? "pointer-events-none" : undefined}><OpenStep {...props} steps={steps} /></div>;
}

function OpenStep({ setup, owner, steps }: { setup: SetupRead; owner: boolean; steps: ReturnType<typeof useSetupSteps> }) {
  const [[draft, setDraft], last] = [useSetupDraft(), useRef<string | null>(null)];
  const template = owner ? setup.templates.find((item) => item.id === steps.template) : undefined;
  const open = template?.id ?? null, back = () => steps.back(null);
  useEffect(() => {
    if (open === null && last.current) document.getElementById(openId(last.current))?.focus();
    last.current = open;
  }, [open]);
  if (template?.id === GENERAL_TEMPLATE_ID) return <GeneralSetup template={template} draft={draft} onDraft={setDraft} onBack={back} />;
  if (template) return <ApplyTemplate template={template} profileZone={setup.timeZone} onBack={back} />;
  const desc = owner ? CHOOSE_DESCRIPTION : STAFF_SETUP_DESCRIPTION;
  return (
    <>
      <PageHeader title="Setup" description={desc} />
      <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:gap-4" aria-label="Templates">
        {setup.templates.map((item) => (
          <li key={item.id} className="min-w-0"><TemplateCard template={item} onChoose={owner ? () => steps.open(item.id) : null} /></li>
        ))}
      </ul>
    </>
  );
}

function TemplateCard({ template: t, onChoose }: { template: IndustryTemplatePreview; onChoose: (() => void) | null }) {
  const [titleId, general] = [`template-${t.id}-title`, t.id === GENERAL_TEMPLATE_ID];
  const rows: [string, ReactNode][] = [
    ["Pipeline stages", t.pipeline.stages.map((s) => s.name).join(", ")],
    ["Appointments", <>{t.resource.name}, {durationLabel(t.resource.slotLengthMinutes)}
      {general ? <span className="block">{HOURS_YOU_GIVE}</span> : hoursNodes(t.resource.weekly)}</>],
    ["Booking page", t.bookingPage.title], ["Recommended connections", connectionsLine(t)],
  ];
  return (
    <Card aria-labelledby={titleId} data-testid={`template-${t.id}`} className="flex h-full flex-col">
      <CardHeader className="mb-2"><CardTitle id={titleId}>{t.label}</CardTitle></CardHeader>
      <CardDescription>{t.summary}</CardDescription>
      <FactList rows={rows} className="mt-4 flex-1 divide-y divide-border-soft" />
      {onChoose ? (
        <Button id={openId(t.id)} variant="secondary" className="mt-4 self-start" onClick={onChoose} aria-describedby={titleId}>
          {general ? "Enter your details" : "See the full preview"}<ArrowRight aria-hidden />
        </Button>
      ) : null}
    </Card>
  );
}

export function ApplyTemplate({ template, profileZone, onBack }: {
  template: IndustryTemplatePreview; profileZone: string | null; onBack: () => void;
}) {
  const [zone, setZone] = useState(() => initialZone(profileZone, browserZone()));
  const [zones, heading] = [useMemo(() => timeZoneChoices(zone), [zone]), useRef<HTMLHeadingElement>(null)];
  useEffect(() => heading.current?.focus(), []);
  const apply = useApplyTemplate(template);
  const submit = (e: FormEvent) => { e.preventDefault(); apply.mutate({ templateId: template.id, timeZone: zone }); };
  return (
    <>
      <Button variant="ghost" className="-ml-2 mb-3" onClick={onBack} disabled={apply.isPending}>
        <ArrowLeft aria-hidden />All templates
      </Button>
      <TemplatePreview template={template} headingRef={heading} />
      <Card aria-labelledby="confirm-title" className="mt-4">
        <CardHeader><CardTitle id="confirm-title">Confirm</CardTitle></CardHeader>
        <form onSubmit={submit} noValidate className="space-y-4">
          <div>
            <Label htmlFor="setup-zone">Time zone</Label>
            <Select id="setup-zone" className="w-full" value={zone} disabled={apply.isPending}
              aria-describedby="setup-zone-hint" onChange={(e) => setZone(e.target.value)}>
              {zones.map((item) => <option key={item} value={item}>{zoneName(item)}</option>)}
            </Select>
            <p id="setup-zone-hint" className="mt-1 text-xs text-meta">
              Your opening hours and appointments use this zone. It is saved to your business details.
            </p>
          </div>
          {apply.isError ? <ErrorNote error={apply.error} reload={isOtherCompany(apply.error)} /> : null}
          <ActionButton type="submit" busy={apply.isPending}
            label="Set up with this template" busyLabel="Set up with this template" />
        </form>
      </Card>
    </>
  );
}

function AppliedView({ setup, applied, owner }: { setup: SetupRead; applied: AppliedSetup; owner: boolean }) {
  const template = setup.templates.find((item) => item.id === applied.templateId);
  const [{ setBusinessName }, profile] = [useSession(), useBusinessProfile()], name = profile.isStale ? undefined : profile.data?.displayName;
  // `general` renames the business, and the answer that said so may have been lost on the way.
  useEffect(() => { if (name) setBusinessName(name); }, [name, setBusinessName]);
  const when = formatDay(applied.appliedAt, setup.timeZone ?? browserZone(), "long");
  return (
    <>
      <PageHeader title="Setup" description="What your template set up, and what is left to do." />
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 lg:gap-4">
        <Card aria-labelledby="applied-title" data-testid="applied-template">
          <CardHeader className="mb-2"><CardTitle id="applied-title">{template?.label ?? applied.templateId}</CardTitle></CardHeader>
          <CardDescription>Set up on {when}{setup.timeZone ? `, in ${zoneName(setup.timeZone)}` : ""}.</CardDescription>
          <ul className="mt-4 grid gap-2">
            {AREA_LINKS.map(([href, Icon, label]) => (
              <li key={href}><Link href={href}
                className="flex min-h-11 items-center gap-3 rounded-md px-2 text-sm font-semibold text-fg hover:bg-tray">
                <span className="text-muted"><Icon size={20} aria-hidden /></span>
                <span className="flex-1">{label}</span><ArrowRight size={18} aria-hidden className="text-muted" />
              </Link></li>
            ))}
          </ul>
        </Card>
        <BookingPageSwitch applied={applied} owner={owner} /><CalendarNote resourceId={applied.resourceId} />
        {template && template.recommendedAgents.length > 0 ? (
          <PreviewCard id="applied-agents-title" title="Agents">
            <ul className="divide-y divide-border-soft">
              {template.recommendedAgents.map((kind) => (
                <li key={kind} className="py-2 first:pt-0 last:pb-0">
                  <Link href={`/agents#${AGENT_ANCHORS[kind]}`} className={`${LINK_CLS} gap-2 text-sm`}>
                    <Robot size={20} aria-hidden />{KIND_COPY[kind].title}
                  </Link><p className="text-xs text-meta">{SENDING_OFF}</p>
                </li>
              ))}
            </ul>
          </PreviewCard>
        ) : null}
      </div>
    </>
  );
}

function BookingPageSwitch({ applied, owner }: { applied: AppliedSetup; owner: boolean }) {
  const [api, qc, { keys }, toast, live] = [useApi(), useQueryClient(), useKeys(), useToast(), applied.published];
  const change = useIntentMutation<{ pageId: string; published: boolean }, { published: boolean }>({
    run: (p, opt) => api.setBookingPagePublished(p.pageId, p.published, opt),
    invalidate: () => [keys.setup, keys.bookingPages],
    onSuccess: async (res) => {
      await qc.cancelQueries({ queryKey: keys.setup });
      qc.setQueryData<SetupRead>(keys.setup, (r) => (r?.applied ? { ...r, applied: { ...r.applied, published: res.published } } : r));
      toast(res.published ? "Your booking page is live." : "Your booking page is off line.");
    },
  });
  return (
    <Card aria-labelledby="applied-page-title" data-testid="applied-page">
      <CardHeader className="mb-2">
        <CardTitle id="applied-page-title" className="flex flex-wrap items-center gap-2">
          <Globe size={20} aria-hidden className="text-meta" />{applied.bookingPageTitle}
        </CardTitle>
        <Badge tone={live ? "success" : "neutral"} live={live}>{live ? "Live" : "Off line"}</Badge>
      </CardHeader>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <Label htmlFor="setup-page-live" className="mb-0">Take the booking page live</Label>
          <p id="setup-page-live-help" className="text-xs text-meta">
            {live ? "Customers can book on it now." : "Customers can't open it until it is live."}
          </p>
        </div>
        <Switch id="setup-page-live" checked={live} disabled={!owner || change.isPending} aria-busy={change.isPending}
          onCheckedChange={(next) => change.mutate({ pageId: applied.bookingPageId, published: next })}
          aria-describedby={owner ? "setup-page-live-help" : "setup-page-live-help setup-page-reason"} />
      </div>
      {owner ? null : <DisabledReason id="setup-page-reason">{OWNER_ONLY_TOGGLE}</DisabledReason>}
      {change.isError ? <ErrorNote error={change.error} /> : null}
      {live && applied.bookingUrl ? (
        <Button asChild variant="secondary" className="mt-3">
          <a href={applied.bookingUrl} target="_blank" rel="noreferrer noopener"><ArrowSquareOut aria-hidden />Open booking page</a>
        </Button>
      ) : null}
    </Card>
  );
}

function CalendarNote({ resourceId }: { resourceId: string }) {
  const connections = useCalendarConnections();
  if (connections.isError) {
    return (
      <Card aria-labelledby="applied-google-title" data-testid="google-unknown">
        <CardHeader className="mb-2"><CardTitle id="applied-google-title">Google Calendar</CardTitle></CardHeader>
        <ErrorNote error={connections.error} retry={() => void connections.refetch()}
          message="We couldn't check your Google Calendar connection." />
        <p className="mt-3 text-sm text-muted">{CALENDAR_CLASH_ADVICE}</p>
      </Card>
    );
  }
  if (!connections.isSuccess || calendarConnected(connections.data, resourceId)) return null;
  const needsReconnect = connections.data.some((i) => i.resourceId === resourceId && i.status === "reauthorize");
  return (
    <Card aria-labelledby="applied-google-title" data-testid="google-not-connected">
      <CardHeader className="mb-2">
        <CardTitle id="applied-google-title">
          {needsReconnect ? "Google Calendar needs to be reconnected" : "Google Calendar is not connected yet"}
        </CardTitle>
      </CardHeader>
      <CardDescription>Connect it so busy times there are kept free on your booking page. {CALENDAR_CLASH_ADVICE}</CardDescription>
      <Button asChild variant="secondary" className="mt-3"><Link href="/account/connections">Go to Connections</Link></Button>
    </Card>
  );
}
