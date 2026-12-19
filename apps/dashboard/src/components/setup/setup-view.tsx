"use client";

import { ArrowLeft, ArrowRight, ArrowSquareOut, CalendarBlank, Globe, LinkSimple, Robot, UsersThree } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";
import type { AppliedSetup, IndustryTemplatePreview, SetupRead } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label, Select } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { FactList, invalidateAll, LINK_CLS, useIntentMutation } from "@/components/account/shared";
import { KIND_COPY, timeZoneChoices, zoneName } from "@/lib/agents";
import { isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { browserZone, useCalendarConnections, useKeys, useSetup } from "@/lib/queries";
import { MANAGE_BUSINESS, useCan } from "@/lib/session";
import { calendarConnected, CONNECTION_LABELS, durationLabel, hoursLines, initialZone, messageTimingLine } from "@/lib/setup";
import { formatDay } from "@/lib/time";

export const SETUP_DESCRIPTION =
  "Pick the template closest to your business. It adds a pipeline, a calendar, a booking page and message wording. " +
  "It changes nothing you already have.";
export const STAFF_SETUP_DESCRIPTION = "Your owner hasn't finished setup yet. These are the templates they can choose from.";
export const APPLIED_DESCRIPTION = "What your template set up, and what is left to do.";
export const SENDING_OFF = "Sending stays off until you approve the wording.";
export const OWNER_ONLY_TOGGLE = "Only an owner can take the booking page live or off line.";
export const ALREADY_SET_UP = "This business was already set up. Showing what is set up now.";
export const CALENDAR_CLASH_ADVICE = "Until it is connected, keep the booking page off line, or watch your calendar for clashes yourself.";

const AGENT_ANCHORS = { appointment_reminder: "reminder-title", review_request: "review-title" } as const;
const AREA_LINKS = [
  ["/calendar", CalendarBlank, "Calendar"],
  ["/customers", UsersThree, "Customers"],
  ["/account/connections", LinkSimple, "Connections"],
] as const;

const connectionsLine = (t: IndustryTemplatePreview) => t.recommendedConnections.map((id) => CONNECTION_LABELS[id]).join(", ") || "None";
const hoursNodes = (weekly: IndustryTemplatePreview["resource"]["weekly"]) =>
  hoursLines(weekly).map((l) => <span key={l} className="block">{l}</span>);
const PreviewCard = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => (
  <Card aria-labelledby={id}><CardHeader className="mb-2"><CardTitle id={id}>{title}</CardTitle></CardHeader>{children}</Card>
);

export function SetupView() {
  const setup = useSetup();
  const owner = useCan(MANAGE_BUSINESS);
  if (setup.isPending) return <><PageHeader title="Setup" /><LoadingRows rows={4} label="Loading setup" /></>;
  if (setup.isError) return <><PageHeader title="Setup" /><ErrorNote error={setup.error} retry={() => void setup.refetch()} /></>;
  return setup.data.applied ? <AppliedView setup={setup.data} applied={setup.data.applied} owner={owner} />
    : <Chooser setup={setup.data} owner={owner} />;
}

function Chooser({ setup, owner }: { setup: SetupRead; owner: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const template = owner ? setup.templates.find((item) => item.id === selected) : undefined;
  if (template) return <ApplyTemplate template={template} profileZone={setup.timeZone} onBack={() => setSelected(null)} />;
  return (
    <>
      <PageHeader title="Setup" description={owner ? SETUP_DESCRIPTION : STAFF_SETUP_DESCRIPTION} />
      <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:gap-4" aria-label="Templates">
        {setup.templates.map((item) => (
          <li key={item.id} className="min-w-0">
            <TemplateCard template={item} onChoose={owner ? () => setSelected(item.id) : null} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function TemplateCard({ template: t, onChoose }: { template: IndustryTemplatePreview; onChoose: (() => void) | null }) {
  const titleId = `template-${t.id}-title`;
  const rows: [string, ReactNode][] = [
    ["Pipeline stages", t.pipeline.stages.map((s) => s.name).join(", ")],
    ["Appointments", <>{t.resource.name}, {durationLabel(t.resource.slotLengthMinutes)}{hoursNodes(t.resource.weekly)}</>],
    ["Booking page", t.bookingPage.title],
    ["Recommended connections", connectionsLine(t)],
  ];
  return (
    <Card aria-labelledby={titleId} data-testid={`template-${t.id}`} className="flex h-full flex-col">
      <CardHeader className="mb-2"><CardTitle id={titleId}>{t.label}</CardTitle></CardHeader>
      <CardDescription>{t.summary}</CardDescription>
      <FactList rows={rows} className="mt-4 flex-1 divide-y divide-border-soft" />
      {onChoose ? (
        <Button variant="secondary" className="mt-4 self-start" onClick={onChoose} aria-describedby={titleId}>
          See the full preview<ArrowRight aria-hidden />
        </Button>
      ) : null}
    </Card>
  );
}

export function ApplyTemplate({ template, profileZone, onBack }: {
  template: IndustryTemplatePreview; profileZone: string | null; onBack: () => void;
}) {
  const api = useApi();
  const router = useRouter();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const toast = useToast();
  const [zone, setZone] = useState(() => initialZone(profileZone, browserZone()));
  const zones = useMemo(() => timeZoneChoices(zone), [zone]);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  const apply = useMutation({
    mutationFn: (input: { templateId: string; timeZone: string }) => api.applyTemplate(input),
    onSuccess: (res) => {
      if (res.replayed) { void invalidateAll(qc, [keys.setup, keys.business]); toast(ALREADY_SET_UP, "info"); return; }
      void invalidateAll(qc, [keys.setup, keys.pipelines, keys.resources, keys.slotsAll, keys.bookingPages, keys.business, keys.agentsAll]);
      toast(`Set up with ${template.label}.`, "success", { keepOnNavigate: true });
      router.push("/");
    },
    onError: (e) => { if (isApiError(e, "conflict")) void qc.invalidateQueries({ queryKey: keys.setup }); },
  });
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
          {apply.isError ? <ErrorNote error={apply.error} /> : null}
          <Button type="submit" disabled={apply.isPending} aria-busy={apply.isPending}>Set up with this template</Button>
        </form>
      </Card>
    </>
  );
}

export function TemplatePreview({ template: t, headingRef }: { template: IndustryTemplatePreview; headingRef?: Ref<HTMLHeadingElement> }) {
  const { resource: r, bookingPage: p } = t;
  const hourRows: [string, ReactNode][] = [
    ["Opening hours", hoursNodes(r.weekly)],
    ["Length", `${durationLabel(r.slotLengthMinutes)}, starting every ${durationLabel(r.slotStepMinutes)}`],
    ...(r.bufferBeforeMinutes > 0 ? [["Kept free before", durationLabel(r.bufferBeforeMinutes)] as [string, ReactNode]] : []),
    ...(r.bufferAfterMinutes > 0 ? [["Kept free after", durationLabel(r.bufferAfterMinutes)] as [string, ReactNode]] : []),
    ["Booking window", `At least ${durationLabel(r.minimumNoticeMinutes)} ahead, up to ${durationLabel(r.bookingHorizonMinutes)} ahead`],
  ];
  const msgRows: [string, ReactNode][] = [
    ...t.messages.map((m): [string, ReactNode] => [
      KIND_COPY[m.agentKind].title,
      <>{m.subject ? <span className="block">{m.subject}</span> : null}<span className="block text-meta">{messageTimingLine(m)}</span></>,
    ]),
    ["Recommended connections", connectionsLine(t)],
  ];
  return (
    <>
      <header className="mb-6 lg:mb-8">
        <h1 ref={headingRef} tabIndex={-1} className="text-2xl leading-tight font-extrabold tracking-display outline-none lg:text-3xl">
          {t.label}
        </h1>
        <p className="mt-2 text-body text-muted">{t.summary}</p>
      </header>
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 lg:gap-4">
        <PreviewCard id="preview-pipeline-title" title={`Pipeline: ${t.pipeline.name}`}>
          <ol className="divide-y divide-border-soft" data-testid="preview-stages">
            {t.pipeline.stages.map((s) => (
              <li key={s.name} className="flex items-center justify-between gap-3 py-2 text-sm text-fg-2 first:pt-0 last:pb-0">
                {s.name}{s.outcome === "won" ? <Badge tone="success">Won</Badge> : s.outcome === "lost" ? <Badge>Lost</Badge> : null}
              </li>
            ))}
          </ol>
        </PreviewCard>
        <PreviewCard id="preview-resource-title" title={`Appointments: ${r.name}`}>
          <FactList testId="preview-hours" rows={hourRows} className="divide-y divide-border-soft" />
        </PreviewCard>
        <PreviewCard id="preview-page-title" title={`Booking page: ${p.title}`}>
          <FactList className="divide-y divide-border-soft"
            rows={[["Description", p.description], ["Shown to customers", p.disclosureText]]} />
          <p className="mt-3 text-xs text-meta">The page starts off line. You take it live from Setup.</p>
        </PreviewCard>
        <PreviewCard id="preview-messages-title" title="Messages">
          <FactList rows={msgRows} className="divide-y divide-border-soft" />
          <p className="mt-3 text-xs text-meta">{SENDING_OFF}</p>
        </PreviewCard>
      </div>
    </>
  );
}

function AppliedView({ setup, applied, owner }: { setup: SetupRead; applied: AppliedSetup; owner: boolean }) {
  const template = setup.templates.find((item) => item.id === applied.templateId);
  const when = formatDay(applied.appliedAt, setup.timeZone ?? browserZone(), "long");
  return (
    <>
      <PageHeader title="Setup" description={APPLIED_DESCRIPTION} />
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 lg:gap-4">
        <Card aria-labelledby="applied-title" data-testid="applied-template">
          <CardHeader className="mb-2"><CardTitle id="applied-title">{template?.label ?? applied.templateId}</CardTitle></CardHeader>
          <CardDescription>Set up on {when}{setup.timeZone ? `, in ${zoneName(setup.timeZone)}` : ""}.</CardDescription>
          <ul className="mt-4 grid gap-2">
            {AREA_LINKS.map(([href, Icon, label]) => (
              <li key={href}>
                <Link href={href} className="flex min-h-11 items-center gap-3 rounded-md px-2 text-sm font-semibold text-fg hover:bg-tray">
                  <span className="text-muted"><Icon size={20} aria-hidden /></span>
                  <span className="flex-1">{label}</span><ArrowRight size={18} aria-hidden className="text-muted" />
                </Link>
              </li>
            ))}
          </ul>
        </Card>
        <BookingPageSwitch applied={applied} owner={owner} />
        <CalendarNote resourceId={applied.resourceId} />
        {template && template.recommendedAgents.length > 0 ? (
          <PreviewCard id="applied-agents-title" title="Agents">
            <ul className="divide-y divide-border-soft">
              {template.recommendedAgents.map((kind) => (
                <li key={kind} className="py-2 first:pt-0 last:pb-0">
                  <Link href={`/agents#${AGENT_ANCHORS[kind]}`} className={`${LINK_CLS} gap-2 text-sm`}>
                    <Robot size={20} aria-hidden />{KIND_COPY[kind].title}
                  </Link>
                  <p className="text-xs text-meta">{SENDING_OFF}</p>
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
  const api = useApi();
  const qc = useQueryClient();
  const { keys } = useKeys();
  const toast = useToast();
  const live = applied.published;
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
