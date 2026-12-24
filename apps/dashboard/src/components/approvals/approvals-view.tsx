"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { idSchema, type ApprovalView } from "@zs/contracts";
import { ActionButton, FactList, LINK_CLS, NoticeStrip, queryFallback, useIntentMutation, When } from "@/components/account/shared";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, PageHeader } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { recordHref, recordLabel } from "@/lib/action-log";
import { isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { createIntentKeys, type IntentKeys } from "@/lib/intent-key";
import { useApproval, useApprovals, useDisplayZone, useKeys } from "@/lib/queries";
import { APPROVE_REPLIES, useCan, useTenantId } from "@/lib/session";
import {
  canApproveHere, canRetry, cardTitle, channelLabel, customerName, doneMessage, elsewhereText, failureText, focusOrder, goneText, linkedNote, lookLink, noteFailure,
  payloadRows, queueRows, requesterLabel, retryLabel, settleFailures, type Decision, type Failures, type QueueRow,
} from "./approvals-model";

type Fact = [label: string, value: ReactNode, testId: string];
const Text = ({ children, className = "", id }: { children: string; className?: string; id?: string }) => (
  <span id={id} className={`block whitespace-pre-wrap [overflow-wrap:anywhere] ${className}`}>{children}</span>
);
const RecordLink = ({ href, children }: { href: string; children: string }) => (
  <Link href={href} className={`${LINK_CLS} max-w-full`}><span className="min-w-0 [overflow-wrap:anywhere]">{children}</span></Link>
);
/** What tells two cards with the same title apart: it describes their buttons. For a send, the address and the words. */
const aboutId = (a: ApprovalView) => `approval-${a.id}-about`, toId = (a: ApprovalView) => `approval-${a.id}-to`;

const sendFacts = (a: ApprovalView, send: NonNullable<ApprovalView["send"]>): Fact[] => [
  ["To", <><RecordLink href={`/customers/${encodeURIComponent(send.contactId)}`}>{customerName(a) ?? "No name on file"}</RecordLink>
    <Text id={toId(a)}>{send.destination ?? "No address when this was written"}</Text></>, "approval-to"],
  ["Channel", channelLabel(send.channel), "approval-channel"],
  ...(send.subject === null ? [] : [["Subject", <Text>{send.subject}</Text>, "approval-subject"] satisfies Fact]),
  ["Message", <Text id={aboutId(a)}>{send.body}</Text>, "approval-body"],
];
function actionFacts(a: ApprovalView): Fact[] {
  const [href, record] = [recordHref(a.target), recordLabel(a.target.type)];
  return [
    ["Action", <Text>{a.actionType}</Text>, "approval-action"],
    ["Record", <>{href ? <RecordLink href={href}>{customerName(a) ?? record}</RecordLink> : <Text>{record}</Text>}
      <Text className="text-meta">{a.target.id}</Text></>, "approval-target"],
    ["What will run", <dl className="mt-1 space-y-1.5 rounded-md bg-inset p-3">
      {payloadRows(a.payload).map(([name, text]) => (
        <div key={name}><dt className="text-xs [overflow-wrap:anywhere] text-muted">{name}</dt><dd><Text>{text}</Text></dd></div>
      ))}
    </dl>, "approval-payload"],
    ["Note from who asked", <Text id={aboutId(a)}>{a.summary}</Text>, "approval-summary"],
  ];
}

function ApprovalCard({ row: { approval: a, failure, gone }, zone, canDecide, busy, onDecide, onDismiss }: {
  row: QueueRow; zone: string; canDecide: boolean; busy: { id: string; decision: Decision } | null;
  onDecide: (a: ApprovalView, decision: Decision) => void; onDismiss: (id: string) => void;
}) {
  const [title, look, titleId] = [cardTitle(a), lookLink(a), `approval-${a.id}`];
  const button = (decision: Decision, label: string, busyLabel: string) => (
    <ActionButton variant={decision === "approve" ? "primary" : "secondary"} label={label} busyLabel={busyLabel}
      aria-label={`${label}: ${title}`} aria-describedby={a.send ? `${toId(a)} ${aboutId(a)}` : aboutId(a)} busy={busy?.id === a.id && busy.decision === decision} disabled={busy !== null}
      onClick={() => onDecide(a, decision)} />
  );
  return (
    <Card aria-labelledby={titleId} data-testid="approval-card" data-approval={a.id} tabIndex={-1} className="outline-none">
      <CardHeader className="mb-3"><CardTitle id={titleId} className="min-w-0 [overflow-wrap:anywhere]">{title}</CardTitle></CardHeader>
      <FactList className="divide-y divide-border-soft" rows={[
        ...(a.send ? sendFacts(a, a.send) : actionFacts(a)),
        ["Asked by", <><Text>{requesterLabel(a)}</Text><When at={a.requestedAt} zone={zone} /></>, "approval-requester"],
        ["Expires", <When at={a.expiresAt} zone={zone} />, "approval-expires"],
      ]} />
      {canDecide && !gone && elsewhereText(a) ? <p className="mt-3 text-sm text-fg-2" data-testid="approval-elsewhere">{elsewhereText(a)}</p> : null}
      {look && !gone ? <Link href={look.href} className={LINK_CLS}>{look.label}</Link> : null}
      {failure ? <div className="mt-3"><ErrorNote error={failure.error} message={failureText(failure)} /></div> : null}
      {failure && gone && goneText(failure) ? <p className="mt-2 text-sm text-muted">{goneText(failure)}</p> : null}
      {canDecide ? (
        <div className="mt-4 grid grid-cols-2 gap-2 sm:flex sm:justify-end">
          {gone ? <Button variant="ghost" aria-label={`Dismiss: ${title}`} onClick={() => onDismiss(a.id)}>Dismiss</Button>
            : button("reject", "Reject", "Rejecting…")}
          {!gone ? (canApproveHere(a) ? button("approve", "Approve", "Approving…") : null)
            : failure && canRetry(failure) ? button(failure.decision, retryLabel(failure), "Trying…") : null}
        </div>
      ) : null}
    </Card>
  );
}

interface Desk { intents: IntentKeys; failures: Failures }
/** Kept in the tenant's cache: a trip to Customers or Plan to fix a refusal loses neither the card nor its key. Sign-out clears it. */
function useDesk() {
  const [qc, queryKey] = [useQueryClient(), useKeys().keys.approvalDesk];
  const { data } = useQuery<Desk>({ queryKey, enabled: false, staleTime: Infinity, gcTime: Infinity,
    initialData: () => ({ intents: createIntentKeys(), failures: new Map() }) });
  const change = (next: (failures: Failures) => Failures) =>
    void qc.setQueryData<Desk>(queryKey, (desk) => desk && { ...desk, failures: next(desk.failures) });
  return { ...data, change };
}

/** The approval that an alert was about: `/approvals?approval=<id>` (A-20). */
function useLinked() {
  const asked = idSchema.safeParse(useSearchParams().get("approval")), id = asked.success ? asked.data : null, read = useApproval(id);
  const standing = isApiError(read.error, "not_found") ? "missing" : read.data?.standing ?? null;
  // After a failed read, an earlier "pending" proves nothing: it may have been decided since.
  const failed = read.isError && (standing === null || standing === "pending");
  return { id, waiting: standing === "pending" && !failed ? read.data! : null, note: id === null || standing === null ? null : linkedNote(standing),
    failed: failed ? { error: read.error, retry: () => void read.refetch() } : null };
}

export function ApprovalsView() {
  const [api, toast, tenantId, canDecide, zone] = [useApi(), useToast(), useTenantId(), useCan(APPROVE_REPLIES), useDisplayZone()];
  const [list, region, linked, shown] = [useApprovals(), useRef<HTMLDivElement>(null), useLinked(), useRef<string | null>(null)];
  const { intents, failures, change } = useDesk(), [qc, keys, order] = [useQueryClient(), useKeys().keys, useRef<string[]>([])];
  const act = useIntentMutation<{ approval: ApprovalView; decision: Decision }, unknown>({
    intents, failOffline: true,
    run: ({ approval, decision }, o) => decision === "approve" ? api.approveApproval(approval.id, o) : api.rejectApproval(approval.id, o),
    keyOf: ({ approval, decision }) => ({ approvalId: approval.id, decision }),
    // The approved action can be of any type, so nothing read before it is trusted after it.
    invalidate: () => [[tenantId]],
    onSuccess: (_result, { approval, decision }) => {
      // Decided for good, also when the list then fails to reload.
      qc.setQueryData<typeof list.data>(keys.approvals, (data) => data && { ...data,
        pages: data.pages.map((page) => ({ ...page, items: page.items.filter((item) => item.id !== approval.id) })) });
      const standing = decision === "approve" ? "approved" as const : "rejected" as const;
      qc.setQueryData<ApprovalView>(keys.approval(approval.id), (data) => data && { ...data, status: standing, standing });
      change((all) => settleFailures(all, approval)); toast(doneMessage(approval, decision), "success");
    },
    onError: (error, { approval, decision }) => change((all) => noteFailure(all, { approval, decision, error })),
  });
  // The button that held the focus may be gone: its card takes it, the nearest one when the card left too, or else the list.
  const focusFirst = useCallback((ids: readonly string[]) => {
    const cards = ids.map((id) => region.current?.querySelector<HTMLElement>(`[data-approval="${id}"]`));
    (cards.find((card) => card) ?? region.current)?.focus({ preventScroll: true });
  }, []);
  const decided = act.isPending ? null : act.variables?.approval.id;
  useEffect(() => { if (decided && document.activeElement === document.body) focusFirst(order.current); }, [decided, act.submittedAt, focusFirst, order]);
  const dismiss = (id: string) => {
    focusFirst(focusOrder(rows, id).slice(1)); change((all) => new Map([...all].filter(([key]) => key !== id)));
  };

  const busy = act.isPending ? { id: act.variables.approval.id, decision: act.variables.decision } : null;
  const isLinked = (a: ApprovalView) => a.id === linked.id;
  // The list can be older than the linked one's own answer: what is decided or out of sight shows its note, not a card.
  const loaded = (list.data?.pages.flatMap((page) => page.items) ?? []).filter((a) => !(linked.note && isLinked(a) && !failures.has(a.id)));
  // The linked one comes first, also when it is on a page that is not loaded yet.
  const all = queueRows(linked.waiting && !loaded.some(isLinked) ? [linked.waiting, ...loaded] : loaded, failures, list.hasNextPage);
  const rows = [...all.filter((row) => isLinked(row.approval)), ...all.filter((row) => !isLinked(row.approval))];
  const opened = list.data !== undefined && rows[0] && isLinked(rows[0].approval) ? linked.id : null;
  useEffect(() => {
    if (opened === null || shown.current === opened) return;
    shown.current = opened;
    region.current?.querySelector<HTMLElement>(`[data-approval="${opened}"]`)?.focus();
  }, [opened, shown]);
  return (
    <>
      <PageHeader title="Approvals" description={canDecide
        ? "Nothing here is sent or changed until you approve it." : "What you asked for. An owner approves or rejects each one."} />
      {queryFallback(list, { rows: 4, label: "Loading approvals", keepData: list.data !== undefined }) ?? (
        <div ref={region} tabIndex={-1} role="group" aria-label="Waiting for a decision" className="space-y-3 outline-none lg:max-w-3xl">
          {list.isError && !list.isFetchNextPageError ? <ErrorNote error={list.error} retry={() => void list.refetch()} /> : null}
          {linked.note && !failures.has(linked.id!) ? <NoticeStrip tone="info" role="status" testId="approval-linked-note">{linked.note}</NoticeStrip> : null}
          {linked.failed && !opened ? <ErrorNote {...linked.failed} message="The approval you opened could not be loaded." /> : null}
          {rows.length === 0 ? (
            <EmptyState title="Nothing is waiting">{canDecide
              ? "Replies and other changes show here when they need your approval." : "Your requests show here until an owner decides."}</EmptyState>
          ) : rows.map((row) => (
            <ApprovalCard key={row.approval.id} row={row} zone={zone} canDecide={canDecide} busy={busy} onDismiss={dismiss}
              onDecide={(approval, decision) => { order.current = focusOrder(rows, approval.id); act.mutate({ approval, decision }); }} />
          ))}
          {list.isFetchNextPageError ? <ErrorNote error={list.error} retry={() => void list.fetchNextPage()} /> : null}
          {list.hasNextPage ? ( // Asking for a page would cancel a reload that is still under way, and keep a decided card.
            <Button variant="secondary" disabled={busy !== null || list.fetchStatus !== "idle"} aria-busy={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading" : "Show older"}</Button>
          ) : null}
        </div>
      )}
    </>
  );
}
