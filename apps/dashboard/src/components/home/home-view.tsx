"use client";

import { ArrowRight, CalendarBlank, ChatCircleDots, CheckCircle, Clock, Globe, MinusCircle, SealCheck, WarningCircle } from "@phosphor-icons/react";
import Link from "next/link";
import { type ReactNode, useMemo, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardTitle, Tray, TrayBody, TrayHeader, TrayTitle } from "@/components/ui/card";
import { KpiTile } from "@/components/ui/kpi-tile";
import { EmptyState, ErrorNote, LoadingRows, Skeleton } from "@/components/ui/states";
import { isPaused, LINK_CLS, OFFLINE, queryFallback } from "@/components/account/shared";
import { bookingCustomerName, type HomeResults } from "@/lib/api";
import { useConnectionChecklist, type ChecklistStatus } from "@/lib/connection-checklist";
import { greetingLine } from "@/lib/greeting";
import { ORIGIN_LABELS, revenueSourceLabel } from "@/lib/lead-sources";
import { plural } from "@/lib/plural";
import { useApprovalCount, useBookings, useDisplayZone, useInboxCount, useResources, useResults, useThreads, useWallet } from "@/lib/queries";
import { bookingTitle, resourceLabel } from "@/lib/resources";
import { APPROVE_REPLIES, READ_BILLING, READ_RESULTS, useCan } from "@/lib/session";
import { addDays, formatDateKey, formatDay, formatRange, formatTime, weekdayOf, zonedDateKey } from "@/lib/time";
import { cn, currencyDigits, formatMinor, formatNumber, weekChange } from "@/lib/utils";
import {
  appointmentsPhrase, formatWeekChange, groupByDay, needsLine, needsModel, nextCutoff, nextTitle,
  readStatus, resourceTone, useNowMinute, WALLET_CAPTION, walletAmount, weekStripDays, weekStripQuery,
} from "./home-model";
import { AlertsLine } from "./alerts-line";
import { BriefingCard, useHomeBriefing } from "./briefing-card";
import { ReconnectNotice } from "./reconnect-notice";
import { SetupLine } from "./setup-line";

const TILE_TONES = {
  accent: "bg-accent-tint text-accent-ink", warn: "bg-warn-tint text-warn",
  success: "bg-success-tint text-success", neutral: "bg-tray text-muted",
} as const;
const CHECK: Record<ChecklistStatus, { tile: "neutral" | "warn"; icon: typeof CheckCircle; badge: "success" | "warn" | "neutral" }> = {
  ok: { tile: "neutral", icon: CheckCircle, badge: "success" }, action: { tile: "warn", icon: WarningCircle, badge: "warn" },
  warn: { tile: "warn", icon: WarningCircle, badge: "warn" }, pending: { tile: "neutral", icon: Clock, badge: "neutral" },
  off: { tile: "neutral", icon: MinusCircle, badge: "neutral" },
};
const LINK_CARD = "card card-live block p-4 lg:px-6 lg:py-5";
const TRAY_LINK = "-my-2 inline-flex min-h-11 items-center gap-1 rounded-pill text-sm font-bold " +
  "text-accent-ink underline-offset-4 hover:underline";
const SUBHEAD = "text-xs font-bold tracking-[0.06em] text-muted uppercase";
const [BAR_PRI, BAR_PREV] = ["h-1.5 rounded-pill bg-primary", "h-1 rounded-pill bg-border-strong"] as const;

const HomeTray = ({ id, title, action, className, children }: {
  id: string; title: string; action?: ReactNode; className?: string | undefined; children: ReactNode;
}) => (
  <Tray className={className} aria-labelledby={id}>
    <TrayHeader><TrayTitle id={id}>{title}</TrayTitle>{action}</TrayHeader>{children}
  </Tray>
);
const TrayLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <Link href={href} className={TRAY_LINK}>{children} <ArrowRight size={16} aria-hidden /></Link>
);
const IconTile = ({ tone, children }: { tone: keyof typeof TILE_TONES; children: ReactNode }) => (
  <span aria-hidden className={cn("flex size-11 shrink-0 items-center justify-center rounded-md", TILE_TONES[tone])}>{children}</span>
);
const NeedsRow = ({ icon, tone, title, detail, foot, arrow = true }: {
  icon: ReactNode; tone: keyof typeof TILE_TONES; title: string; detail: string; foot?: ReactNode; arrow?: boolean;
}) => (
  <span className="flex items-start gap-3 lg:gap-4">
    <IconTile tone={tone}>{icon}</IconTile>
    <span className="min-w-0 flex-1">
      <span className="tabular block text-body leading-6 font-bold text-fg">{title}</span>
      <span className="block text-caption text-muted">{detail}</span>{foot}
    </span>{arrow ? <ArrowRight size={18} aria-hidden className="mt-1 shrink-0 text-muted" /> : null}
  </span>
);
const Bar = ({ v, max, cls }: { v: number; max: number; cls: string }) => (
  <span className={cn("block", cls)} style={{ width: `${(v / max) * 100}%` }} />
);

function WeekTile({ id, label, compare, format, valueTestId, step = 1, className, children }: {
  id: string; label: string; compare: { thisWeek: number; lastWeek: number }; format: (v: number) => string;
  valueTestId: string; step?: number; className?: string; children: ReactNode;
}) {
  const [change, max] = [weekChange(compare.thisWeek, compare.lastWeek), Math.max(compare.thisWeek, compare.lastWeek, 1)];
  const bars = [["This week", compare.thisWeek, "bg-primary"], ["Same time last week", compare.lastWeek, "bg-border-strong"]] as const;
  return (
    <KpiTile scrub={false} testId={`tile-${id}`} valueTestId={valueTestId} label={label} value={compare.thisWeek}
      format={(v) => format(Math.round(v / step) * step)} {...(change === null ? {} : { delta: change })}
      formatDelta={formatWeekChange} deltaLabel={change === null ? "None in the same span last week" : "vs last week"}
      sparkline={false} {...(className ? { className } : {})}>
      <ul className="space-y-1.5 text-xs" aria-label="This week and last week">
        {bars.map(([n, v, bar]) => (
          <li key={n} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
            <span className="text-meta">{n}</span><span className="tabular text-fg-2">{format(v)}</span>
            <span aria-hidden className="col-span-2 h-1.5 overflow-hidden rounded-pill bg-tray">
              <Bar v={v} max={max} cls={cn("h-full rounded-pill", bar)} />
            </span>
          </li>
        ))}
      </ul>{children}
    </KpiTile>
  );
}
const SourceRows = ({ label, bySource }: {
  label: string; bySource: { source: keyof typeof ORIGIN_LABELS; thisWeek: number; lastWeek: number }[];
}) => (
  <ul className="space-y-1.5 border-t border-border pt-3 text-sm" aria-label={`${label} by source`}>
    {bySource.map((i) => (
      <li key={i.source} className="flex items-baseline justify-between gap-2" data-source={i.source}>
        <span className="min-w-0 text-fg-2">{ORIGIN_LABELS[i.source]}</span>
        <span className="tabular shrink-0 whitespace-nowrap text-fg">
          {formatNumber(i.thisWeek)} <span className="text-meta">last {formatNumber(i.lastWeek)}</span>
        </span>
      </li>
    ))}
  </ul>
);
function RevenueTile({ data }: { data: HomeResults }) {
  const [[main, ...others], won] = [data.revenue, data.wonDeals];
  if (!main) {
    const none = won.thisWeek + won.lastWeek === 0;
    const msg = none ? "Revenue shows here once a deal with a value moves to a won stage."
      : `${formatNumber(won.thisWeek)} won this week and ${formatNumber(won.lastWeek)} last week. ` +
        "Add a value on the pipeline board to count them.";
    return (
      <Card className="col-span-2 lg:col-span-1" aria-labelledby="revenue-title">
        <CardTitle id="revenue-title" className="text-sm font-bold text-muted">Revenue this week</CardTitle>
        <EmptyState title={none ? "No deals won yet this week" : "Won deals have no value yet"}>{msg}</EmptyState>
      </Card>
    );
  }
  const scale = 10 ** currencyDigits(main.currency);
  const maxSrc = Math.max(...main.bySource.map((i) => Math.max(i.thisWeek, i.lastWeek)), 1);
  return (
    <WeekTile id="revenue" label="Revenue this week" compare={main} format={(v) => formatMinor(v, main.currency)}
      valueTestId="revenue-value" step={main.thisWeek % scale === 0 ? scale : 1} className="col-span-2 lg:col-span-1 lg:self-stretch">
      <p className="tabular text-xs text-meta">{formatNumber(won.thisWeek)} won this week, {formatNumber(won.lastWeek)} last week.</p>
      <div className="border-t border-border pt-3">
        <h3 className={cn("mb-2", SUBHEAD)}>By lead source</h3>
        <ul className="grid gap-3 sm:grid-cols-3 sm:gap-5">
          {main.bySource.map((i) => (
            <li key={i.source} data-source={i.source}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="text-fg-2">{revenueSourceLabel(i.source)}</span>
                <span className="tabular font-medium text-fg">{formatMinor(i.thisWeek, main.currency)}{" "}
                  <span className="text-xs font-normal text-meta">last {formatMinor(i.lastWeek, main.currency)}</span></span>
              </div>
              <div className="mt-1 space-y-0.5" aria-hidden>
                <Bar v={i.thisWeek} max={maxSrc} cls={BAR_PRI} /><Bar v={i.lastWeek} max={maxSrc} cls={BAR_PREV} />
              </div>
            </li>
          ))}
        </ul>
        <p className="mt-3 flex items-center gap-4 text-xs text-meta">
          {[[BAR_PRI, "This week"], [BAR_PREV, "Last week"]].map(([cls, word]) => (
            <span key={word} className="inline-flex items-center gap-1.5"><span aria-hidden className={cn("w-4", cls)} />{word}</span>
          ))}
        </p>
      </div>
      {others.length > 0 ? (
        <div className="border-t border-border pt-3"><h3 className={SUBHEAD}>Other currencies</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {others.map((o) => (
              <li key={o.currency} className="flex justify-between gap-3"><span className="text-fg-2">{o.currency}</span>
                <span className="tabular text-fg">{formatMinor(o.thisWeek, o.currency)}{" "}
                  <span className="text-xs text-meta">last week {formatMinor(o.lastWeek, o.currency)}</span></span></li>
            ))}
          </ul>
        </div>
      ) : null}
    </WeekTile>
  );
}
function ResultsSection() {
  const [resources, zone] = [useResources(), useDisplayZone()];
  const query = useMemo(() => (resources.isPending ? null : { zone, weekStart: "monday" as const }), [resources.isPending, zone]);
  const results = useResults(query);
  const ranges = results.isSuccess
    ? `This week: ${formatRange(results.data.thisWeek.from, results.data.thisWeek.to, results.data.zone)}. ` +
      "Compared with the same span of last week: " +
      `${formatRange(results.data.lastWeek.from, results.data.lastWeek.to, results.data.zone)}. ` +
      `Times in ${results.data.zone.replaceAll("_", " ")}.` : "";
  return (
    <HomeTray id="results-title" title="Results" className="lg:col-span-12" action={results.isSuccess ? (
      <p className="text-caption text-muted" title={ranges}>
        <span aria-hidden>Since {formatDay(results.data.thisWeek.from, results.data.zone)}, compared with the same time last week</span>
        <span className="sr-only" data-testid="results-ranges">{ranges}</span>
      </p>
    ) : null}>
      {isPaused(resources) || isPaused(results) ? (
        <ErrorNote error={OFFLINE} retry={() => (resources.isPending ? resources.refetch() : results.refetch())} />
      ) : results.isPending ? (
        <div aria-busy="true" aria-label="Loading results" className="grid grid-cols-2 gap-1.5 lg:grid-cols-[2fr_1fr_1fr] lg:gap-2">
          <Skeleton className="col-span-2 h-40 lg:col-span-1" /><Skeleton className="h-40" /><Skeleton className="h-40" />
        </div>
      ) : results.isError ? <ErrorNote error={results.error} retry={() => results.refetch()} /> : (
        <TrayBody className="grid-cols-2 items-stretch lg:grid-cols-[2fr_1fr_1fr]">
          <RevenueTile data={results.data} />
          <WeekTile id="leads" label="New leads" compare={results.data.leads} format={formatNumber} valueTestId="tile-value">
            <SourceRows label="New leads" bySource={results.data.leads.bySource} /></WeekTile>
          <WeekTile id="bookings" label="Bookings" compare={results.data.bookings} format={formatNumber} valueTestId="tile-value">
            <SourceRows label="Bookings" bySource={results.data.bookings.bySource} /></WeekTile>
        </TrayBody>
      )}
    </HomeTray>
  );
}
function WalletCard({ className }: { className?: string }) {
  const wallet = useWallet(true);
  const fallback = queryFallback(wallet, { rows: 2, label: "Loading the wallet" });
  const w = wallet.data;
  return (
    <HomeTray id="wallet-title" title="Wallet" className={className}>
      {fallback ? <Card>{fallback}</Card> : w!.balance === 0 ? (
        <EmptyState title="No money in the wallet yet">{WALLET_CAPTION}</EmptyState>
      ) : (
        <TrayBody><Card data-testid="wallet-balance">
          <p className="text-sm font-bold text-muted">Available</p>
          <p className="tabular mt-1 text-[32px] leading-none font-extrabold tracking-display text-fg">
            {walletAmount(w!.available, w!.currency)}</p>
          {w!.reserved > 0 ? (
            <p className="tabular mt-2 text-caption text-fg-2">
              {walletAmount(w!.reserved, w!.currency)} held for jobs in progress, of {walletAmount(w!.balance, w!.currency)}</p>
          ) : null}
          <p className="mt-3 text-caption text-muted">{WALLET_CAPTION}</p>
        </Card></TrayBody>
      )}
    </HomeTray>
  );
}
const CustomerTag = ({ name }: { name: string | null }) => (
  <><Avatar name={name} size="sm" /><span className="min-w-0 truncate text-caption text-fg-2">{name ?? "No customer linked"}</span></>
);
const ItemCopy = ({ label, detail }: { label: string; detail: string }) => (
  <><p className="text-sm font-bold text-fg">{label}</p><p className="text-caption text-muted">{detail}</p></>
);

function ChecklistCard({ checklist, className }: { checklist: Needs["checklist"]; className?: string }) {
  const open = checklist.data?.filter((item) => item.status === "action").length ?? 0;
  const fallback = queryFallback(checklist, { keepData: Boolean(checklist.data) });
  return (
    <HomeTray id="checklist-title" title="Connections" className={className}
      action={<TrayLink href="/account/connections">Manage</TrayLink>}>
      <Card>
        {checklist.data ? <p className="sr-only">{open > 0 ? `${open} need${open === 1 ? "s" : ""} you` : "None need you"}</p> : null}
        {fallback ?? (
          <>
            <ul className="divide-y divide-border">
              {(checklist.data ?? []).map((item) => {
                const c = CHECK[item.status];
                return (
                  <li key={item.id} data-testid={`checklist-${item.id}`} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                    <IconTile tone={c.tile}><c.icon size={20} /></IconTile>
                    <div className="min-w-0 flex-1"><ItemCopy label={item.label} detail={item.detail} /></div>
                    <Badge tone={c.badge} className="shrink-0">{item.badge}</Badge>
                  </li>
                );
              })}
            </ul>
            {checklist.isError ? <div className="mt-3"><ErrorNote error={checklist.error} retry={() => checklist.refetch()} /></div> : null}
          </>
        )}
      </Card>
    </HomeTray>
  );
}
function NextAppointments({ needs, className }: { needs: Needs; className?: string }) {
  const { now, zone, bookings, resources } = needs;
  const upcoming = bookings.data?.items ?? [];
  const fallback = isPaused(bookings) || isPaused(resources) ? <ErrorNote error={OFFLINE} retry={needs.retry} />
    : bookings.isPending || resources.isPending ? <LoadingRows rows={3} />
    : bookings.isError ? <ErrorNote error={bookings.error} retry={() => bookings.refetch()} />
    : resources.isError ? <ErrorNote error={resources.error} retry={() => resources.refetch()} /> : null;
  return (
    <HomeTray id="next-title" title="Next appointments" className={className} action={<TrayLink href="/calendar">Calendar</TrayLink>}>
      {fallback ? <Card>{fallback}</Card> : upcoming.length === 0 ? (
        <EmptyState title="No appointments coming up">Open slots show on the calendar.</EmptyState>
      ) : (
        <TrayBody className="flex-1 content-start">
          {groupByDay(upcoming, now, zone).map((day) => (
            <Card key={day.key}>
              <p className={cn("mb-2 flex justify-between gap-3", SUBHEAD)}>
                <span>{day.heading}</span><span>{formatDateKey(day.key)}</span>
              </p>
              <ul className="divide-y divide-border">
                {day.items.map((b) => {
                  const [res, customer] = [resources.data?.find((r) => r.id === b.resourceId), bookingCustomerName(b)];
                  const title = bookingTitle(b, res);
                  return (
                    <li key={b.id} className="flex gap-3 py-3 last:pb-0 sm:gap-4">
                      <p className="tabular w-20 shrink-0 pt-px text-sm font-bold text-fg">{formatTime(b.startsAt, zone)}</p>
                      <div className="min-w-0 flex-1">
                        <h3 className="truncate text-body font-semibold text-fg">{title.text}</h3>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                          <CustomerTag name={customer} />
                          {res && !title.fromService ? (
                            <Badge className="ml-auto" tone={resourceTone(res.id, resources.data)}>{resourceLabel(res)}</Badge>
                          ) : b.source === "website" ? (
                            <Badge className="ml-auto" tone="neutral"><Globe aria-hidden />Website</Badge>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          ))}
        </TrayBody>
      )}
    </HomeTray>
  );
}

function useNeeds() {
  const [waiting, threads, checklist] = [useInboxCount(), useThreads(), useConnectionChecklist()];
  const canApprove = useCan(APPROVE_REPLIES), approvals = useApprovalCount(canApprove);
  const [now, zone] = [useNowMinute(), useDisplayZone()];
  const [cutoff, setCutoff] = useState(() => new Date().toISOString());
  const from = nextCutoff(cutoff, now, zone);
  if (from !== cutoff) setCutoff(from);
  const [bookings, resources] = [useBookings({ from, limit: 4 }), useResources()];
  const reads = [threads, ...(canApprove ? [approvals] : []), checklist, bookings, resources];
  const today = now ?? Date.parse(from), toApprove = canApprove ? approvals.data?.pending ?? 0 : 0;
  const model = needsModel({
    waiting, approvals: toApprove, statuses: reads.map(readStatus), checklist: checklist.data,
    threads: threads.data?.pages[0]?.items, bookings: bookings.data?.items, now: today, zone,
  });
  const retry = () => { for (const r of reads) if (r.isError || isPaused(r)) void r.refetch(); };
  return { ...model, clock: now, now: today, waiting, canApprove, toApprove, approvals, threads, checklist, bookings, resources, retry };
}
type Needs = ReturnType<typeof useNeeds>;

const peopleLine = (names: string[]) => {
  const short = names.map((n) => {
    const first = n.split(/\s+/)[0] ?? n;
    return n.includes("@") || first.length <= 2 || first.endsWith(".") ? n : first;
  });
  return short.length <= 4 ? short.join(", ") : `${short.slice(0, 3).join(", ")} and ${short.length - 3} more`;
};
const settledConnections = (items: readonly { label: string }[]) => {
  const labels = items.map((i) => i.label);
  if (!labels.length) return "Open Connections to see them";
  const list = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `${list} ${labels.length === 1 ? "is" : "are"} in Connections`;
};
const readFail = (q: { isPending: boolean; isError: boolean; fetchStatus: string }) =>
  isPaused(q) ? { title: "Couldn't check", detail: "You look offline" }
    : q.isPending ? { title: "Checking…", detail: "Loading" }
    : q.isError ? { title: "Couldn't check", detail: "Open to try again" } : null;

function NeedsYou({ needs, className }: { needs: Needs; className?: string }) {
  const { waiting, canApprove, toApprove, approvals, threads, checklist, bookings, resources, next, now, zone, actions, people, count, state } = needs;
  const open = actions.length;
  const [inbox, calendar] = [readFail(threads), readFail(bookings) ?? (next ? readFail(resources) : null)];
  const connections = open > 0 ? null : readFail(checklist);
  const [resource, customer] = [resources.data?.find((r) => r.id === next?.resourceId), next ? bookingCustomerName(next) : null];
  const inboxTitle = inbox?.title ?? (waiting > 0 ? `${formatNumber(waiting)} waiting for you`
    : threads.hasNextPage ? "No recent replies waiting" : "Inbox clear");
  const inboxDetail = inbox?.detail ?? (waiting > 0 ? "Replies and reviews in Inbox"
    : threads.hasNextPage ? "Older conversations not checked" : "No replies or reviews waiting");
  const calendarTitle = calendar?.title ?? (next ? nextTitle(next.startsAt, now, zone) : "No appointments coming up");
  const calendarDetail = calendar?.detail ?? (next ? (next.title ?? customer ?? "Next appointment") : "Open slots are on the calendar");
  const connTitle = connections?.title ?? (open > 0
    ? `${formatNumber(open)} connection${open === 1 ? "" : "s"} need${open === 1 ? "s" : ""} you` : "No connection needs you");
  const connDetail = connections?.detail ?? (open > 0
    ? (checklist.isError ? "Couldn't check the others. Open Connections to try again." : "Open Connections to fix them.")
    : settledConnections(checklist.data ?? []));
  const approve = readFail(approvals);
  const badgeCls = "tabular inline-flex size-[22px] items-center justify-center rounded-pill bg-ink text-xs font-extrabold text-ink-on";

  return (
    <Tray className={className} aria-label="Needs you now">
      <TrayHeader>
        <TrayTitle className="flex items-center gap-2">Needs you
          {state === "settled" ? <span className={badgeCls} aria-label={plural(count, "item", "items")}>{count}</span> : null}
        </TrayTitle>
      </TrayHeader>
      <TrayBody>
        <Link href="/inbox" className={LINK_CARD}>
          <NeedsRow icon={<ChatCircleDots size={22} />} title={inboxTitle} detail={inboxDetail}
            tone={inbox || (waiting === 0 && threads.hasNextPage) ? "neutral" : waiting > 0 ? "accent" : "success"}
            foot={!inbox && people.length > 0 ? (
              <span className="mt-2.5 flex items-center gap-2.5">
                <span aria-hidden className="flex shrink-0 -space-x-2">
                  {people.slice(0, 4).map((name, i) => (
                    <span key={`${name}-${i}`} className="rounded-pill bg-surface ring-2 ring-surface">
                      <Avatar name={name} size="sm" />
                    </span>
                  ))}
                </span>
                <span className="min-w-0 truncate text-caption text-fg-2">{peopleLine(people)}</span>
              </span>
            ) : undefined} />
        </Link>
        {canApprove ? (
          <Link href="/approvals" className={LINK_CARD}>
            <NeedsRow icon={<SealCheck size={22} />} tone={approve ? "neutral" : toApprove > 0 ? "accent" : "success"}
              title={approve?.title ?? (toApprove > 0 ? `${plural(toApprove, "approval", "approvals")} waiting` : "Nothing to approve")}
              detail={approve?.detail ?? (toApprove > 0 ? "Nothing is sent or changed until you approve it" : "New requests show in Approvals")} />
          </Link>
        ) : null}
        <Link href="/calendar" className={LINK_CARD}>
          <NeedsRow icon={<CalendarBlank size={22} />} tone={calendar ? "neutral" : "accent"}
            title={calendarTitle} detail={calendarDetail}
            foot={!calendar && next ? (
              <span className="mt-2.5 flex flex-wrap items-center gap-2"><CustomerTag name={customer} />
                {resource ? <Badge tone={resourceTone(resource.id, resources.data)}>{resourceLabel(resource)}</Badge> : null}
              </span>
            ) : undefined} />
        </Link>
        {!connections && open > 0 ? (
          <section className="card p-4 lg:px-6 lg:py-5" aria-label={connTitle}>
            <NeedsRow icon={<WarningCircle size={22} />} tone="warn" title={connTitle} detail={connDetail} arrow={false} />
            <ul className="mt-4 divide-y divide-border rounded-md bg-inset px-3.5">
              {actions.map((item, i) => (
                <li key={item.id} className="flex flex-wrap items-center gap-3 py-3">
                  <div className="min-w-0 flex-1 basis-48"><ItemCopy label={item.label} detail={item.detail} /></div>
                  {item.actionLabel ? (
                    <Button asChild variant={i === 0 ? "primary" : "secondary"} className="shrink-0">
                      <Link href="/account/connections">{item.actionLabel}</Link>
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <Link href="/account/connections" className={LINK_CARD}>
            <NeedsRow icon={!connections && open > 0 ? <WarningCircle size={22} /> : <CheckCircle size={22} />}
              tone={connections ? "neutral" : open > 0 ? "warn" : "success"} title={connTitle} detail={connDetail} />
          </Link>
        )}
      </TrayBody>
    </Tray>
  );
}

function WeekStrip({ now, className }: { now: number | null; className?: string }) {
  const [zone, resources] = [useDisplayZone(), useResources()];
  if (isPaused(resources)) {
    return <div className={cn("tray p-1.5!", className)}><ErrorNote error={OFFLINE} retry={() => resources.refetch()} /></div>;
  }
  return now === null || resources.isPending ? <div aria-hidden className={cn("h-[102px]", className)} />
    : <WeekDays now={now} zone={zone} className={className} />;
}

function WeekDays({ now, zone, className }: { now: number; zone: string; className?: string | undefined }) {
  const today = zonedDateKey(now, zone);
  const monday = addDays(today, 1 - weekdayOf(today));
  const bookings = useBookings(useMemo(() => weekStripQuery(monday, zone), [monday, zone]));
  if (bookings.isError || isPaused(bookings)) {
    return (
      <div className={cn("tray p-1.5!", className)}>
        <ErrorNote error={bookings.error ?? OFFLINE}
          message={bookings.isError ? "Couldn't load this week's appointments." : undefined} retry={() => bookings.refetch()} />
      </div>
    );
  }
  const days = weekStripDays(bookings.data ?? { items: [], incomplete: false, loaded: 0 },
    Array.from({ length: 7 }, (_, i) => addDays(monday, i)), zone);
  const loading = bookings.isPending;
  return (
    <div className={className}>
      <ol aria-label="Days this week" aria-busy={loading || undefined} className="tray grid grid-cols-7 gap-0.5 p-1.5!">
        {days.map((day) => {
          const [isToday, past] = [day.key === today, day.key < today];
          const [weekday = "", rest = ""] = formatDateKey(day.key, "long").split(", ");
          const dot = loading ? "skeleton"
            : day.known === "unknown" ? "ring-1 ring-border-strong ring-inset" : day.count > 0 ? "bg-primary" : "bg-transparent";
          const txtCls = isToday ? "text-accent-ink" : past ? "text-muted" : "text-fg";
          return (
            <li key={day.key} aria-label={`${weekday}, ${rest}${isToday ? ", today" : ""}${loading ? "" : appointmentsPhrase(day)}`}
              aria-current={isToday ? "date" : undefined}
              className={cn("flex flex-col items-center gap-0.5 rounded-[20px] py-2 text-[11px] font-bold tracking-[0.04em] uppercase",
                isToday ? "bg-surface text-accent-ink shadow-card" : past ? "text-muted" : "text-fg-2")}>
              <span aria-hidden>{weekday.slice(0, 3)}</span>
              <b aria-hidden className={cn("tabular text-lg leading-6 font-extrabold tracking-normal", txtCls)}>
                {Number(day.key.slice(8))}
              </b>
              <i aria-hidden className={cn("size-1.5 rounded-pill", dot)} />
            </li>
          );
        })}
      </ol>
      <p aria-hidden className="mt-1.5 flex items-center justify-end gap-1.5 px-2 text-xs text-meta">
        <i className="size-1.5 rounded-pill bg-primary" />Days with appointments
      </p>
    </div>
  );
}

export function HomeView() {
  const [reports, billing, needs] = [useCan(READ_RESULTS), useCan(READ_BILLING), useNeeds()];
  const { clock: now, zone, count, state, retry } = needs, home = useHomeBriefing();
  return (
    <>
      <header className="mb-5 grid items-end gap-6 lg:mb-8 lg:grid-cols-[1fr_minmax(0,520px)] lg:gap-8 lg:pt-2">
        <div className="min-w-0">
          <p className="min-h-5 text-caption font-semibold text-muted">{now === null ? null : formatDay(new Date(now), zone, "long")}</p>
          <h1 className="mt-1 text-2xl leading-tight font-extrabold tracking-display lg:text-3xl">This week</h1>
          <p className="mt-2 text-body text-muted">
            {greetingLine(now, zone)} {needsLine(state, count)}{" "}
            {state === "unknown" ? (
              <><button type="button" onClick={retry} className={`-my-3 ${LINK_CLS}`}>Try again</button>{" "}</>
            ) : null}
            {reports ? "Results compare with the same time last week." : null}
          </p>
        </div>
        <WeekStrip now={now} className="hidden lg:grid" />
      </header>
      <BriefingCard home={home} className="mb-3 lg:mb-4" />
      {home.hasStep ? null : <SetupLine />}<ReconnectNotice /><AlertsLine />
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-flow-dense lg:grid-cols-12 lg:gap-4">
        <NeedsYou needs={needs} className="lg:col-span-7" /><WeekStrip now={needs.clock} className="lg:hidden" />
        <NextAppointments needs={needs} className="lg:col-span-5 lg:self-stretch" />
        {reports ? <ResultsSection /> : null}
        <ChecklistCard checklist={needs.checklist} className="lg:col-span-5 lg:col-start-8" />
        {billing ? <WalletCard className="lg:col-span-7" /> : null}
      </div>
    </>
  );
}
