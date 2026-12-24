"use client";

import {
  ArrowRight, CalendarBlank, Check, ChatCircleDots, Clock, Envelope, Globe, Info, PaperPlaneTilt, Robot,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tray, TrayHeader, TrayTitle } from "@/components/ui/card";
import { Input, Label, Textarea } from "@/components/ui/input";
import { EmptyState, ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import {
  ActionButton, BackLink, LINK_CLS, NoticeStrip, PickPlaceholder, SplitPane, useIntentMutation, When,
} from "@/components/account/shared";
import { useNowMinute } from "@/components/home/home-model";
import {
  isApiError, type EmailEntry, type NewReply, type ReplyRecord, type ReplyStatus,
  type RequestEntry, type ResourceSummary, type ThreadDetail, type ThreadSummary,
} from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { useAgentActorId, useDisplayZone, useKeys, useResources, useThread, useThreads } from "@/lib/queries";
import { resourceLabel } from "@/lib/resources";
import { APPROVE_REPLIES, useCan, useSession } from "@/lib/session";
import { zonedDateKey } from "@/lib/time";
import { cn, formatPhone, relativeTime } from "@/lib/utils";

export const QUEUED_MESSAGE = "Approved. The reply is queued for delivery.";
export const AGENT_AUTHOR = "the follow-up agent";
const DESCRIPTION = "Website requests, emails and your replies, one thread per customer or sender.";
const CHANNEL_LABELS: Record<RequestEntry["channel"], string> = { booking_page: "Booking page", widget: "Website widget" };
const STEP_OUTCOME: Partial<Record<ReplyStatus, string>> = {
  approved: "It is queued for delivery.", sent: "It was sent.", failed: "Its delivery failed.",
};
export const REPLY_STATUS: Record<
  Exclude<ReplyStatus, "discarded">,
  { label: string; tone: "neutral" | "info" | "success" | "danger"; icon?: ReactNode }
> = {
  draft: { label: "Draft", tone: "neutral" },
  approved: { label: "Approved and queued", tone: "info", icon: <Clock aria-hidden /> },
  sent: { label: "Sent", tone: "success", icon: <Check aria-hidden /> },
  failed: { label: "Failed", tone: "danger" },
};
export function actorName(actor: ReplyRecord["draftedBy"] | null, agentId: string | null = null, viewerId: string | null = null): string {
  if (actor && viewerId !== null && actor.userId === viewerId) return "you";
  if (actor?.email) return actor.email;
  if (actor && agentId !== null && actor.userId === agentId) return AGENT_AUTHOR;
  return "a former team member";
}

const Solid = ({ children }: { children: ReactNode }) => <span className="inline-flex rounded-pill bg-surface">{children}</span>;
const NoticeCard = ({ testId, children }: { testId: string; children: ReactNode }) => (
  <div className="card flex items-start gap-3 p-4 text-sm text-fg-2 lg:px-5" data-testid={testId}>
    <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-md bg-accent-tint text-accent-ink">
      <Info size={20} />
    </span>
    <div>{children}</div>
  </div>
);
const IncomingBubble = ({ dataAttrs, head, footer, children }: {
  dataAttrs: { "data-entry": string; "data-content-pending"?: boolean }; head: ReactNode; footer: ReactNode; children: ReactNode;
}) => (
  <li className="flex flex-col items-start" {...dataAttrs}>
    <div className="max-w-full rounded-[20px] rounded-tl-md bg-tray px-4 py-3 text-body text-fg sm:max-w-[85%]">
      <p className="mb-1 flex flex-wrap items-center gap-1.5 text-xs font-bold text-fg-2">{head}</p>{children}
    </div>
    <p className="mt-1.5 text-xs font-semibold break-words text-meta">{footer}</p>
  </li>
);
const EDGE = "shadow-[inset_0_0_0_1px_var(--border)]";
const ThreadBadges = ({ thread: t }: { thread: ThreadSummary }) => (
  <>
    {([
      t.kind === "visitor" && { cls: EDGE, node: <><Globe aria-hidden />Website visitor</> },
      t.kind === "sender" && { cls: EDGE, node: <><Envelope aria-hidden />Email sender</> },
      t.needsReply && { tone: "info" as const, node: "Needs reply" },
      t.needsReview && { tone: "warn" as const, node: "Needs review" },
      t.drafts > 0 && { tone: "accent" as const, node: `${t.drafts} draft${t.drafts === 1 ? "" : "s"}` },
    ] as const).map((b, i) => (b ? (
      <Solid key={i}>
        <Badge {...("tone" in b ? { tone: b.tone } : {})} {...("cls" in b ? { className: b.cls } : {})}>{b.node}</Badge>
      </Solid>
    ) : null))}
  </>
);

function ThreadRows({ selectedId }: { selectedId: string | null }) {
  const [threads, zone, now] = [useThreads(), useDisplayZone(), useNowMinute()];
  if (threads.isPending) return <div className="card p-4"><LoadingRows rows={6} label="Loading conversations" /></div>;
  if (threads.isError && !threads.isFetchNextPageError) {
    return <div className="card p-4"><ErrorNote error={threads.error} retry={() => threads.refetch()} /></div>;
  }
  const items = threads.data.pages.flatMap((page) => page.items);
  if (items.length === 0) {
    return (
      <EmptyState title="No conversations yet">
        Website requests, emails and your replies show here, one thread per customer or sender.
      </EmptyState>
    );
  }
  return (
    <div>
      <ul aria-label="Conversations" className="grid grid-cols-1 gap-1.5">
        {items.map((t) => {
          const active = t.id === selectedId;
          return (
            <li key={t.id} data-thread-id={t.id}>
              <Link href={`/inbox/${t.id}`} aria-current={active ? "true" : undefined} className={cn(
                "relative flex gap-3 rounded-lg p-3.5 transition-quick shadow-card",
                active ? "bg-accent-tint" : "bg-surface hover:shadow-card-hover")}>
                <Avatar name={t.name} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className={cn("truncate text-sm tracking-[-0.01em] text-fg",
                      t.needsReply || t.needsReview ? "font-extrabold" : "font-bold")}>{t.name}</span>
                    <time dateTime={t.lastActivityAt} className="shrink-0 text-xs font-semibold text-meta">
                      {relativeTime(t.lastActivityAt, now ?? Date.now(), zone)}
                    </time>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-caption [overflow-wrap:anywhere] text-muted">
                    {t.preview ?? "No message"}
                  </span>
                  <span className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-meta empty:hidden">
                    <ThreadBadges thread={t} />
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {threads.isFetchNextPageError ? (
        <div className="mt-2"><ErrorNote error={threads.error} retry={() => threads.fetchNextPage()} /></div>
      ) : null}
      {threads.hasNextPage ? (
        <ActionButton variant="secondary" className="mt-2 w-full" busy={threads.isFetchingNextPage}
          label="Show more conversations" busyLabel="Show more conversations" onClick={() => threads.fetchNextPage()} />
      ) : null}
    </div>
  );
}

function RequestBubble({ entry, zone, resources, now }: {
  entry: RequestEntry; zone: string; resources: ResourceSummary[] | undefined; now: number;
}) {
  const res = entry.booking ? resources?.find((i) => i.id === entry.booking!.resourceId) : undefined;
  const [bZone, past] = [res?.timeZone ?? zone, entry.booking ? Date.parse(entry.booking.startsAt) < now : false];
  const cardCls = "mt-3 flex min-h-11 items-center gap-3 rounded-md bg-surface px-3 py-2.5 " +
    "shadow-[inset_0_0_0_1px_var(--border)] transition-quick hover:shadow-[inset_0_0_0_1px_var(--accent)]";
  return (
    <IncomingBubble dataAttrs={{ "data-entry": "request" }}
      head={<><Globe size={14} aria-hidden />Website request · {CHANNEL_LABELS[entry.channel]}</>}
      footer={<>{entry.name}, <When at={entry.at} zone={zone} /></>}>
      {entry.notes ? <p className="break-words whitespace-pre-wrap">{entry.notes}</p>
        : <p className="text-muted">No message with this request.</p>}
      {entry.booking ? (
        <Link href={`/calendar?date=${zonedDateKey(entry.booking.startsAt, bZone)}&calendar=${entry.booking.resourceId}`}
          className={cardCls}>
          <span aria-hidden className={cn("flex size-10 shrink-0 items-center justify-center rounded-md",
            past ? "bg-tray text-muted" : "bg-accent-tint text-accent-ink")}><CalendarBlank size={18} /></span>
          <span className="min-w-0 flex-1">
            {past ? (
              <span className="flex flex-wrap items-center gap-1.5 text-xs font-bold tracking-[0.04em] text-muted uppercase">
                <Badge>Past</Badge>{res ? resourceLabel(res) : "Appointment"}
              </span>
            ) : (
              <span className="block text-xs font-bold tracking-[0.04em] text-muted uppercase">
                Booked {res ? resourceLabel(res) : "an appointment"} for
              </span>
            )}
            <span className={cn("block font-bold", past ? "text-fg-2" : "text-accent-ink")}>
              <When at={entry.booking.startsAt} zone={bZone} />
            </span>
          </span>
          <ArrowRight size={16} aria-hidden className={cn("shrink-0", past ? "text-muted" : "text-accent-ink")} />
        </Link>
      ) : null}
    </IncomingBubble>
  );
}

const EmailBubble = ({ entry, zone }: { entry: EmailEntry; zone: string }) => (
  <IncomingBubble dataAttrs={{ "data-entry": "email", "data-content-pending": entry.contentPending }}
    head={<><Envelope size={14} aria-hidden />Email</>}
    footer={<>{entry.fromName ?? entry.fromAddress}, <When at={entry.at} zone={zone} /></>}>
    <p className="font-bold break-words">
      <span className="sr-only">Subject: </span>{entry.subject ?? <span className="font-normal text-muted">No subject</span>}
    </p>
    {entry.contentPending ? <p className="mt-1 text-muted">The message text is not shown yet.</p> : null}
  </IncomingBubble>
);

export const ADD_ORDER_ADDRESS = "This reply can go only to the address the order was placed from. Add that address to the customer record to approve it.";
export const LOOK_UP_AGAIN = "It can go only to the address the order was placed from. For a new reply, the order must be looked up again.";
function ReplyBubble({ reply, zone, addressLocked = false, agentId = null, viewerId = null, children }: {
  reply: ReplyRecord; zone: string; addressLocked?: boolean; agentId?: string | null; viewerId?: string | null; children?: ReactNode;
}) {
  const status = reply.status === "discarded" ? null : REPLY_STATUS[reply.status];
  const byAgent = agentId !== null && reply.draftedBy.userId === agentId;
  const meta: ReactNode[] = [
    <>Drafted by {actorName(reply.draftedBy, agentId, viewerId)}, <When at={reply.createdAt} zone={zone} /></>,
    reply.approvedAt && <>Approved by {actorName(reply.approvedBy, agentId, viewerId)}, <When at={reply.approvedAt} zone={zone} /></>,
    reply.settledAt && <>{reply.status === "failed" ? "Delivery failed" : "Delivered"} <When at={reply.settledAt} zone={zone} /></>,
    reply.deliveryReason === "destination_changed" && "Not sent: the customer's address changed after approval.",
    reply.deliveryReason === "agents_stopped" && "Not sent: your team stopped the agents before it went out.",
    // connections.md C-33: an order reply is never drafted again for another address.
    reply.deliveryReason === "destination_changed" && addressLocked && LOOK_UP_AGAIN,
  ].filter(Boolean);
  return (
    <li className="flex flex-col items-end outline-none" tabIndex={-1}
      data-entry="reply" data-reply-id={reply.id} data-status={reply.status}>
      <div className="max-w-[85%] rounded-[20px] rounded-tr-md bg-accent-tint px-4 py-3 text-body text-fg">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-xs font-bold break-words text-fg-2"><span className="sr-only">Subject: </span>{reply.subject}</p>
          {byAgent ? <Solid><Badge data-testid="agent-draft"><Robot aria-hidden />Follow-up agent</Badge></Solid> : null}
          <span aria-live="polite">
            {status ? <Solid><Badge tone={status.tone} data-testid="reply-status">{status.icon}{status.label}</Badge></Solid> : null}
          </span>
        </div>
        <p className="break-words whitespace-pre-wrap">{reply.body}</p>
      </div>
      <p className="mt-1.5 text-right text-xs font-semibold text-meta">
        {meta.map((line, i) => <span key={i}>{i > 0 ? <br /> : null}{line}</span>)}
      </p>{children}
    </li>
  );
}

type Step = { kind: "approve" | "discard"; replyId: string };
export function stepNotice(
  error: unknown, thread: Pick<ThreadDetail, "entries"> | undefined, replyId: string,
  agentId: string | null, viewerId: string | null = null,
): { tone: "info" | "danger"; message: string } {
  const message = isApiError(error) ? error.message : "Something went wrong. Try again.";
  if (!isApiError(error, "conflict")) return { tone: "danger", message };
  if (error.reason === "not_draft" && thread) {
    const reply = thread.entries.find((e) => e.type === "reply" && e.reply.id === replyId);
    if (!reply) {
      const s = error.details.status;
      if (s === "discarded") return { tone: "info", message: "Someone discarded this draft first." };
      const outcome = typeof s === "string" ? STEP_OUTCOME[s as ReplyStatus] : undefined;
      if (outcome) return { tone: "info", message: `Someone already approved this draft. ${outcome}` };
    } else if (reply.type === "reply" && reply.reply.status !== "draft") {
      const by = actorName(reply.reply.approvedBy, agentId, viewerId);
      return { tone: "info", message: `Already approved by ${by}. ${STEP_OUTCOME[reply.reply.status] ?? STEP_OUTCOME.approved}` };
    }
  }
  const stale = error.reason === "not_draft" || error.reason === "approved_by_other" || error.reason === "destination_changed";
  return { tone: "danger", message: stale ? `${message} The thread was reloaded.` : message };
}

export function focusAfterStep(
  kind: Step["kind"], replyId: string,
  entries: readonly ({ type: "reply"; reply: { id: string; status: ReplyStatus } } | { type: "request" } | { type: "email" })[],
): { replyId: string } | "messages" | null {
  const replies = entries.flatMap((e) => (e.type === "reply" ? [e.reply] : []));
  const reply = replies.find((i) => i.id === replyId);
  if (reply?.status === "draft") return null;
  if (reply) return { replyId };
  const next = kind === "discard" ? replies.find((i) => i.status === "draft") : undefined;
  return next ? { replyId: next.id } : "messages";
}

function ThreadEntries({ thread, zone }: { thread: ThreadDetail; zone: string }) {
  const [api, { keys }, toast, resources] = [useApi(), useKeys(), useToast(), useResources()];
  const [canApprove, canDraft, agentId, { session }] = [useCan(APPROVE_REPLIES), useCan("inbox.drafts"), useAgentActorId(), useSession()];
  const viewerId = session.status === "signed_in" ? session.userId : null;
  const [now, messages] = [useNowMinute() ?? Date.now(), useRef<HTMLOListElement>(null)];
  const [landing, setLanding] = useState<Step | null>(null);

  const step = useIntentMutation<Step, ReplyRecord>({
    run: (in_, opt) => (in_.kind === "approve" ? api.approveReply(in_.replyId, opt, thread.email) : api.discardReply(in_.replyId, opt)),
    invalidate: () => [keys.inboxAll],
    onSuccess: (_r, in_) => {
      setLanding(in_);
      toast(in_.kind === "approve" ? QUEUED_MESSAGE : "Draft discarded.", in_.kind === "approve" ? "success" : "info");
    },
  });
  useEffect(() => {
    if (!landing) return;
    const target = focusAfterStep(landing.kind, landing.replyId, thread.entries);
    if (target === null) return;
    setLanding(null);
    if (target === "messages") messages.current?.focus();
    else messages.current?.querySelector<HTMLElement>(`[data-reply-id="${target.replyId}"]`)?.focus();
  }, [landing, thread.entries]);

  const notice = step.isError ? stepNotice(step.error, thread, step.variables.replyId, agentId, viewerId) : null;
  const noEmailRecord = thread.email === null && thread.contactId ? `/customers/${thread.contactId}` : null;
  return (
    <>
      {thread.olderEntries ? <p className="pb-3 text-xs text-meta">Older messages are not shown. This shows the latest 200.</p> : null}
      {notice ? (
        <div className="pb-3" data-testid="reply-step-error">
          {notice.tone === "info" ? <NoticeStrip tone="info" role="status">{notice.message}</NoticeStrip>
            : <ErrorNote error={step.error} message={notice.message} />}
        </div>
      ) : null}
      <ol ref={messages} tabIndex={-1} aria-label="Messages" className="flex-1 space-y-5 px-1 py-1 outline-none lg:px-2">
        {thread.entries.map((entry) => entry.type === "request" ? (
          <RequestBubble key={`r-${entry.id}`} entry={entry} zone={zone} resources={resources.data} now={now} />
        ) : entry.type === "email" ? <EmailBubble key={`e-${entry.id}`} entry={entry} zone={zone} /> : (
          <ReplyBubble key={`m-${entry.reply.id}`} reply={entry.reply} zone={zone} addressLocked={entry.addressLocked === true}
            agentId={agentId} viewerId={viewerId}>
            {entry.reply.status === "draft" ? (
              <DraftActions reply={entry.reply} addressLocked={entry.addressLocked === true} canApprove={canApprove} canDiscard={canDraft} noEmailRecord={noEmailRecord}
                busy={step.isPending && step.variables?.replyId === entry.reply.id}
                onStep={(kind) => step.mutate({ kind, replyId: entry.reply.id })} />
            ) : canApprove && !entry.addressLocked && entry.reply.status === "failed" && entry.reply.deliveryReason === "destination_changed" ? (
              <RedraftAction noEmailRecord={noEmailRecord} busy={step.isPending && step.variables?.replyId === entry.reply.id}
                onRedraft={() => step.mutate({ kind: "approve", replyId: entry.reply.id })} />
            ) : null}
          </ReplyBubble>
        ))}
      </ol>
    </>
  );
}

const ActionCol = ({ children }: { children: ReactNode }) => (
  <div className="mt-2 flex max-w-[85%] flex-col items-end gap-2">{children}</div>
);
export function DraftActions({ reply, addressLocked = false, canApprove, canDiscard, noEmailRecord = null, busy, onStep }: {
  reply: ReplyRecord; addressLocked?: boolean; canApprove: boolean; canDiscard: boolean; noEmailRecord?: string | null; busy: boolean;
  onStep: (kind: "approve" | "discard") => void;
}) {
  const note = `draft-note-${reply.id}`;
  const noEmail = canApprove && noEmailRecord !== null;
  return (
    <ActionCol>
      <div id={note} className="text-right text-xs text-muted">
        {!canApprove ? <p>Waiting for an owner to approve it before it is queued to send.</p>
          : noEmail ? (
            <><p>{addressLocked ? ADD_ORDER_ADDRESS : "Add an email address to the customer record to approve it."}</p>
              <Link href={noEmailRecord!} className={`-mb-2 ${LINK_CLS}`}>Open customer record</Link></>
          ) : <p>Approving queues it for delivery by email.</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {canDiscard ? (
          <ActionButton variant="secondary" busy={busy} label="Discard" busyLabel="Discard" onClick={() => onStep("discard")} />
        ) : null}
        {canApprove ? (
          <ActionButton busy={busy} disabled={busy || noEmail} label="Approve and queue" busyLabel="Approve and queue"
            icon={<PaperPlaneTilt aria-hidden />} aria-describedby={note} onClick={() => onStep("approve")} />
        ) : null}
      </div>
    </ActionCol>
  );
}
export const RedraftAction = ({ busy, onRedraft, noEmailRecord = null }: {
  busy: boolean; onRedraft: () => void; noEmailRecord?: string | null;
}) => (
  <ActionCol>
    <ActionButton variant="secondary" busy={busy} disabled={busy || noEmailRecord !== null}
      label="Draft again for the new address" busyLabel="Draft again for the new address"
      icon={<PaperPlaneTilt aria-hidden />} onClick={onRedraft} />
    {noEmailRecord !== null ? <Link href={noEmailRecord} className={`-mb-2 ${LINK_CLS}`}>Add an email in the customer record</Link> : null}
  </ActionCol>
);
export const composerSubmit = ({ body, pending, justSaved }: {
  body: string; pending: boolean; justSaved: boolean;
}): "ignore" | "empty" | "save" => (pending ? "ignore" : body.trim() === "" ? (justSaved ? "ignore" : "empty") : "save");

function Composer({ thread }: { thread: ThreadDetail }) {
  const [api, { keys }, toast, canApprove] = [useApi(), useKeys(), useToast(), useCan(APPROVE_REPLIES)];
  const [form, setForm] = useState({ subject: "", body: "" });
  const [[empty, setEmpty], [justSaved, setJustSaved], reply] = [useState(false), useState(false), useRef<HTMLTextAreaElement>(null)];
  const save = useIntentMutation<NewReply, ReplyRecord>({
    run: (in_, opt) => api.draftReply(in_, opt), invalidate: () => [keys.inboxAll],
    onSuccess: (_r, in_) => {
      setForm((c) => (c.body.trim() === in_.body && (c.subject.trim() || null) === in_.subject ? { subject: "", body: "" } : c));
      setEmpty(false); setJustSaved(true);
      toast(canApprove
        ? "Draft saved. Approve it to queue it for delivery."
        : "Draft saved. An owner approves it before it is queued to send.");
    },
  });
  const edit = (p: Partial<typeof form>) => { setForm({ ...form, ...p }); setJustSaved(false); if (p.body !== undefined) setEmpty(false); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const action = composerSubmit({ body: form.body, pending: save.isPending, justSaved });
    if (action === "ignore") return;
    if (action === "empty") { setEmpty(true); reply.current?.focus(); return; }
    setEmpty(false);
    save.mutate({ contactId: thread.contactId!, subject: form.subject.trim() || null, body: form.body.trim() });
  };
  return (
    <form className="card space-y-3 p-4 lg:px-5" onSubmit={submit} noValidate>
      {thread.email === null ? (
        <NoticeStrip tone="warn">
          This customer has no email address yet. You can draft a reply, but it can only be approved once their record has an email.
        </NoticeStrip>
      ) : null}
      <div>
        <Label htmlFor="reply-subject">Subject (optional)</Label>
        <Input id="reply-subject" maxLength={200} aria-describedby="reply-subject-help" value={form.subject}
          onChange={(e) => edit({ subject: e.target.value })} />
        <p id="reply-subject-help" className="mt-1 text-xs text-meta">Leave it empty to use “Message from” and your business name.</p>
      </div>
      <div>
        <Label htmlFor="reply">{thread.drafts > 0 ? `Write another reply to ${thread.name}` : `Reply to ${thread.name}`}</Label>
        <Textarea ref={reply} id="reply" rows={3} maxLength={5000} value={form.body}
          className="min-h-20 aria-invalid:shadow-[inset_0_0_0_1px_var(--danger)]"
          aria-invalid={empty || isApiError(save.error, "validation") || undefined}
          aria-describedby={empty ? "reply-error reply-help" : "reply-help"} onChange={(e) => edit({ body: e.target.value })} />
      </div>
      {empty ? <p id="reply-error" role="alert" className="text-sm text-danger">Write a reply first.</p> : null}
      {save.isError ? <ErrorNote error={save.error} /> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p id="reply-help" className="min-w-0 flex-1 basis-56 text-xs text-meta">
          {canApprove ? "Saved as a draft first. You approve it before it is queued to send."
            : "Saved as a draft. An owner approves it before it is queued to send."}
        </p>
        <ActionButton type="submit" className="ml-auto" busy={save.isPending} label="Save draft" busyLabel="Save draft" />
      </div>
    </form>
  );
}

function ThreadPane({ id }: { id: string }) {
  const [thread, zone, heading] = [useThread(id), useDisplayZone(), useRef<HTMLHeadingElement>(null)];
  const loaded = thread.isSuccess;
  useEffect(() => { if (loaded) heading.current?.focus(); }, [id, loaded]);
  if (thread.isPending) {
    return <div className="tray"><div className="card p-4"><LoadingRows rows={4} label="Loading conversation" /></div></div>;
  }
  if (thread.isError) {
    return (
      <div className="tray">
        <ErrorNote error={thread.error} retry={isApiError(thread.error, "not_found") ? undefined : () => thread.refetch()} />
      </div>
    );
  }
  const d = thread.data;
  const rejected = d.entries.find((e): e is RequestEntry => e.type === "request")?.status === "rejected";
  return (
    <article aria-labelledby="thread-title" className="tray flex flex-col gap-1.5 lg:gap-2" data-thread-kind={d.kind}>
      <header className="flex flex-wrap items-start justify-between gap-3 px-2 pt-2 pb-2 lg:px-4 lg:pt-3">
        <div className="flex min-w-0 items-start gap-3">
          <Avatar name={d.name} size="lg" />
          <div className="min-w-0">
            <h2 id="thread-title" ref={heading} tabIndex={-1}
              className="text-xl leading-tight font-extrabold tracking-[-0.02em] break-words outline-none">{d.name}</h2>
            {d.email || d.phone ? (
              <p className="mt-0.5 text-caption break-words text-muted">
                {d.email}{d.email && d.phone ? " · " : null}
                {d.phone ? <span className="whitespace-nowrap">{formatPhone(d.phone)}</span> : null}
              </p>
            ) : null}
            <p className="mt-2 flex flex-wrap gap-1.5 empty:hidden"><ThreadBadges thread={d} /></p>
          </div>
        </div>
        {d.contactId ? <Link href={`/customers/${d.contactId}`} className={`-my-1 text-sm ${LINK_CLS}`}>Customer record</Link> : null}
      </header>
      <section aria-label="Conversation" className="card p-4 lg:p-5"><ThreadEntries thread={d} zone={zone} /></section>
      {d.kind === "customer" ? <Composer key={d.id} thread={d} />
        : d.kind === "sender" ? (
          <NoticeCard testId="sender-notice">
            <p>This sender is not linked to a customer. Email from them shows here; replying to it is not available yet.</p>
          </NoticeCard>
        ) : (
          <NoticeCard testId="visitor-notice">
            {rejected ? (
              <p>You kept this visitor apart from your customers. Replies go to customers, so there is nothing to reply to here.</p>
            ) : (
              <>
                <p>
                  This website request is not linked to a customer yet. Review it in Customers before replying:
                  linking it moves it into that customer&apos;s thread.
                </p>
                <Button asChild className="mt-3"><Link href="/customers">Review in Customers <ArrowRight aria-hidden /></Link></Button>
              </>
            )}
          </NoticeCard>
        )}
    </article>
  );
}

export function InboxView({ selectedId }: { selectedId: string | null }) {
  const threads = useThreads();
  const failed = threads.isError && !threads.data;
  const linkCls = "inline-flex min-h-11 items-center rounded-pill px-3 text-sm font-bold text-muted hover:bg-tray hover:text-fg";
  return (
    <>
      <PageHeader title="Inbox" description={selectedId ? <span className="hidden lg:inline">{DESCRIPTION}</span> : DESCRIPTION}
        actions={<Link href="/inbox/transcripts" className={linkCls}>Transcripts</Link>} />
      <SplitPane listCls={cn(selectedId && "hidden lg:block")} detailCls={cn(!selectedId && "hidden lg:block")}
        list={
          <Tray aria-labelledby="conversations-title">
            <TrayHeader><TrayTitle id="conversations-title">Conversations</TrayTitle></TrayHeader>
            <ThreadRows selectedId={selectedId} />
          </Tray>
        }
        detail={selectedId ? (
          <><BackLink href="/inbox" label="Inbox" className="-ml-2 mb-2 lg:hidden" /><ThreadPane id={selectedId} /></>
        ) : (
          <PickPlaceholder icon={ChatCircleDots} minH="min-h-[520px]"
            title={failed ? "No conversations to show" : "Pick a conversation"}
            body={failed ? "Conversations show here once they load." : "Select a conversation to read it and reply."} />
        )} />
    </>
  );
}
