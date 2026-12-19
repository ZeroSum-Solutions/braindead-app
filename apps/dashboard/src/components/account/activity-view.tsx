"use client";

import { CaretRight, GearSix, Robot, SealCheck, UserCircle } from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ActionLogEntry } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tray, TrayBody, TrayHeader, TrayTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { isApiError } from "@/lib/api";
import { actionLabel, actorLabel, approvalBadge, outcomeLabel, recordHref, recordLabel, shortId } from "@/lib/action-log";
import { useActionLog, useActionReceipt, useDisplayZone } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { formatDay, formatTime } from "@/lib/time";
import { BackLink, FactList, RowIcon } from "./shared";

export const ACTIVITY_OWNER_ONLY = "Only an owner can see the activity log.";
export const ACTIVITY_DESCRIPTION =
  "Every action in your business, who did it and how it ended. Message text and addresses stay out of this list.";
export const receiptHref = (id: string) => `/account/activity/${encodeURIComponent(id)}`;
const ownerOnly = <EmptyState title="Owners only">{ACTIVITY_OWNER_ONLY}</EmptyState>;

function useWhen() {
  const zone = useDisplayZone();
  const yr = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric" }).format(d);
  const nowYr = yr(new Date());
  return (at: string) => {
    const then = yr(new Date(at));
    return <time dateTime={at}>{formatDay(at, zone)}{then === nowYr ? "" : `, ${then}`}, {formatTime(at, zone)}</time>;
  };
}

/** Latches true on 403 so a later unrelated error never reveals stale rows. */
function useDenied(owner: boolean, error: unknown): boolean {
  const [refused, setRefused] = useState(false);
  const forbidden = isApiError(error, "forbidden");
  useEffect(() => { if (forbidden) setRefused(true); }, [forbidden]);
  return !owner || refused || forbidden;
}

export function ActivityView() {
  const owner = useCan("reports");
  const log = useActionLog(owner);
  const when = useWhen();
  const list = useRef<HTMLUListElement>(null);
  const focusFrom = useRef<number | null>(null);
  const entries = log.data?.pages.flatMap((page) => page.items) ?? [];
  useEffect(() => {
    if (focusFrom.current === null || entries.length <= focusFrom.current) return;
    list.current?.querySelectorAll<HTMLAnchorElement>("a[data-action]")[focusFrom.current]?.focus();
    focusFrom.current = null;
  }, [entries.length]);
  return (
    <>
      <PageHeader title="Activity" description={ACTIVITY_DESCRIPTION} />
      {useDenied(owner, log.error) ? ownerOnly : (
        <Tray aria-labelledby="activity-list-title" aria-busy={log.isPending}>
          <TrayHeader><TrayTitle id="activity-list-title">Recent actions</TrayTitle></TrayHeader>
          <TrayBody className="px-2 pb-2">
            {log.isPending ? <LoadingRows rows={5} label="Loading actions" /> : null}
            {log.isError && !log.isFetchNextPageError ? <ErrorNote error={log.error} retry={() => void log.refetch()} /> : null}
            {log.isSuccess && entries.length === 0 ? (
              <EmptyState title="Nothing yet">Actions show here as you and your agents work.</EmptyState>
            ) : null}
            {entries.length > 0 ? (
              <ul ref={list} className="grid grid-cols-1 gap-1.5 lg:gap-2" aria-label="Actions">
                {entries.map((entry: ActionLogEntry) => {
                  const Icon = entry.actor.kind === "agent" ? Robot : entry.actor.kind === "system" ? GearSix : UserCircle;
                  const approval = entry.approval ? approvalBadge(entry.approval) : null;
                  return (
                    <li key={entry.id}>
                      <Link href={receiptHref(entry.id)} data-action={entry.id} data-approval-card={entry.approval ? "" : undefined}
                        className="flex min-h-14 w-full items-center gap-3 rounded-md bg-surface p-3 text-left shadow-card">
                        <RowIcon icon={Icon} />
                        <span className="min-w-0 flex-1">
                          <span className="block font-bold [overflow-wrap:anywhere] text-fg">{actionLabel(entry.actionType)}</span>
                          <span className="block text-sm text-muted">
                            {actorLabel(entry.actor)} · <span className="whitespace-nowrap">{when(entry.createdAt)}</span>
                          </span>
                          <span className="block text-sm text-meta">{recordLabel(entry.target.type)} {shortId(entry.target.id)}</span>
                          <span className="mt-1.5 flex flex-wrap gap-1.5">
                            <Badge tone="neutral">{outcomeLabel(entry.outcome)}</Badge>
                            {approval ? (
                              <><Badge tone={approval.tone}><SealCheck aria-hidden />{approval.label}</Badge>
                                <Badge tone="neutral">Receipt</Badge></>
                            ) : null}
                          </span>
                        </span>
                        <CaretRight size={16} aria-hidden className="shrink-0 text-meta" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {log.isFetchNextPageError ? (
              <div className="mt-2"><ErrorNote error={log.error} retry={() => void log.fetchNextPage()} /></div>
            ) : null}
            {log.hasNextPage ? (
              <Button variant="secondary" className="mt-1" disabled={log.isFetchingNextPage} aria-busy={log.isFetchingNextPage}
                onClick={() => { focusFrom.current = entries.length; void log.fetchNextPage(); }}>
                {log.isFetchingNextPage ? "Loading" : "Show older"}
              </Button>
            ) : null}
          </TrayBody>
        </Tray>
      )}
    </>
  );
}

export function ReceiptView({ id }: { id: string }) {
  const owner = useCan("reports");
  const receipt = useActionReceipt(id, owner);
  const when = useWhen();
  const denied = useDenied(owner, receipt.error);
  const entry = receipt.isError ? undefined : receipt.data;
  const record = entry ? recordHref(entry.target) : null;
  const rows: [string, ReactNode][] = entry ? [
    ["By", entry.actor.kind === "person" && entry.actor.memberId !== null
      ? <>{actorLabel(entry.actor)} <span className="font-normal text-muted">(role today) · member {shortId(entry.actor.memberId)}</span></>
      : actorLabel(entry.actor)],
    ["When", when(entry.createdAt)],
    ["Outcome", <Badge tone="neutral">{outcomeLabel(entry.outcome)}</Badge>],
    ["Record", <>
      {record
        ? <Link href={record} className="text-accent-ink underline-offset-4 hover:underline">{recordLabel(entry.target.type)}</Link>
        : recordLabel(entry.target.type)}{" "}
      <span className="font-normal text-muted">{entry.target.id}</span>
    </>],
    ["Approval", entry.approval ? (
      <span className="flex flex-wrap items-center gap-2">
        <Badge tone={approvalBadge(entry.approval).tone}>{approvalBadge(entry.approval).label}</Badge>
        <span className="font-normal text-muted">as it stands today · {entry.approval.id}</span>
      </span>
    ) : "None needed"],
    ["Action type", <code className="font-normal">{entry.actionType}</code>],
    ["Receipt ID", <span className="font-normal text-muted">{entry.id}</span>],
  ] : [];
  return (
    <>
      <PageHeader title="Receipt" description="What ran, who ran it, the record it touched and how it ended."
        actions={<BackLink href="/account/activity" label="Activity" />} />
      {denied ? ownerOnly : (
        <Tray aria-labelledby="receipt-title" aria-busy={receipt.isPending}>
          <TrayHeader><TrayTitle id="receipt-title">{entry ? actionLabel(entry.actionType) : "Action"}</TrayTitle></TrayHeader>
          <div className="px-2 pb-2">
            {receipt.isPending ? <LoadingRows rows={4} label="Loading receipt" /> : null}
            {receipt.isError ? (
              <ErrorNote error={receipt.error} retry={isApiError(receipt.error, "not_found") ? undefined : () => void receipt.refetch()} />
            ) : null}
            {entry ? (
              <div data-receipt={entry.id}>
                <FactList rows={rows} className="divide-y divide-border-soft rounded-md bg-surface px-3 shadow-card"
                  rowCls="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-3 py-2.5" dtCls="text-sm text-muted"
                  ddCls="min-w-0 text-sm font-semibold [overflow-wrap:anywhere] text-fg" />
              </div>
            ) : null}
          </div>
        </Tray>
      )}
    </>
  );
}
