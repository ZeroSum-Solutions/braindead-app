"use client";

import { ArrowLeft, CheckCircle, Clock, Info, Plug, WarningCircle, X } from "@phosphor-icons/react";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent } from "@/components/ui/dialog";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { useToast } from "@/components/ui/toast";
import { ApiError, defaultMessage } from "@/lib/api";
import type { ReturnNotice } from "@/lib/calendar-sync";
import { useIntentKey } from "@/lib/intent-key";
import { formatDay, formatTime } from "@/lib/time";
import { cn } from "@/lib/utils";

export const OFFLINE = new ApiError("network", defaultMessage("network"));
export const LINK_CLS = "inline-flex min-h-11 items-center font-bold text-accent-ink underline-offset-4 hover:underline";
export const isPaused = (q: { isPending: boolean; fetchStatus: string }) => q.isPending && q.fetchStatus === "paused";
export const describeIds = (...ids: (string | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;
export const invalidateAll = (qc: ReturnType<typeof useQueryClient>, list: readonly QueryKey[]) =>
  Promise.allSettled(list.map((queryKey) => qc.invalidateQueries({ queryKey })));

export interface StatusMeta { label: string; tone: "success" | "warn" | "neutral"; icon: typeof CheckCircle }
export const CONN_STATUS = {
  active: { label: "Connected", tone: "success", icon: CheckCircle },
  reauthorize: { label: "Reconnect needed", tone: "warn", icon: WarningCircle },
  disconnecting: { label: "Disconnecting", tone: "neutral", icon: Clock },
} as const satisfies Record<string, StatusMeta>;

const TONE_STYLE = {
  success: { cls: "bg-success-tint", icon: CheckCircle, iconCls: "text-success" },
  info: { cls: "bg-info-tint", icon: Info, iconCls: "text-info" },
  warn: { cls: "bg-warn-tint", icon: WarningCircle, iconCls: "text-warn" },
  danger: { cls: "bg-danger-tint", icon: WarningCircle, iconCls: "text-danger" },
  muted: { cls: "bg-inset", icon: Info, iconCls: "text-muted" },
} as const;

export const When = ({ at, zone }: { at: string; zone: string }) => (
  <><span className="whitespace-nowrap">{formatDay(at, zone)}</span>, <span className="whitespace-nowrap">{formatTime(at, zone)}</span></>
);

export const RowIcon = ({ icon: Icon }: { icon: typeof CheckCircle }) => (
  <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-md bg-tray text-accent-ink">
    <Icon size={18} />
  </span>
);

export const BackLink = ({ href, label, className }: { href: string; label: string; className?: string }) => (
  <Link href={href} className={cn(
    "inline-flex min-h-11 items-center gap-2 rounded-pill px-3 text-sm font-bold text-muted hover:bg-tray hover:text-fg",
    className,
  )}><ArrowLeft size={16} aria-hidden /> {label}</Link>
);

export const SplitPane = ({ list, detail, listCls, detailCls }: {
  list: ReactNode; detail: ReactNode; listCls?: string; detailCls?: string;
}) => (
  <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(320px,400px)_minmax(0,1fr)]">
    <div className={listCls}>{list}</div>
    <div className={detailCls}>{detail}</div>
  </div>
);

export const PickPlaceholder = ({ title, body, icon: Icon, minH = "min-h-[320px]" }: {
  title: string; body: string; icon?: typeof CheckCircle; minH?: string;
}) => (
  <div className={cn("tray flex flex-col items-center justify-center gap-2 px-6 text-center", minH)}>
    {Icon ? (
      <span aria-hidden className="flex size-12 items-center justify-center rounded-md bg-surface text-accent-ink shadow-card">
        <Icon size={24} />
      </span>
    ) : null}
    <p className="font-bold text-fg">{title}</p>
    <p className="max-w-64 text-sm text-muted">{body}</p>
  </div>
);

export const FactList = ({ rows, testId, className, rowCls, dtCls, ddCls }: {
  rows: readonly [string, ReactNode, string?][]; testId?: string;
  className?: string; rowCls?: string; dtCls?: string; ddCls?: string;
}) => (
  <dl data-testid={testId} className={className}>
    {rows.map(([label, value, itemTestId]) => (
      <div key={itemTestId ?? label} className={rowCls ?? "py-2 first:pt-0 last:pb-0"}>
        <dt className={dtCls ?? "text-xs font-semibold text-meta"}>{label}</dt>
        <dd className={ddCls ?? "text-sm text-fg-2"} data-testid={itemTestId}>{value}</dd>
      </div>
    ))}
  </dl>
);

export const Warning = ({ testId, children }: { testId: string; children: string }) => (
  <p className="flex items-start gap-1.5 text-xs text-fg-2" data-testid={testId}>
    <WarningCircle size={16} aria-hidden className="mt-px shrink-0 text-warn" /><span>{children}</span>
  </p>
);

export const StatusBadge = ({ meta: { icon: Icon, label, tone }, testId }: { meta: StatusMeta; testId: string }) => (
  <Badge tone={tone} data-testid={testId}><Icon aria-hidden />{label}</Badge>
);

export const NoticeStrip = ({ tone, role, testId, className, children }: {
  tone: keyof typeof TONE_STYLE; role?: "alert" | "status"; testId?: string; className?: string; children: ReactNode;
}) => {
  const { cls, icon: Icon, iconCls } = TONE_STYLE[tone];
  return (
    <p role={role} data-testid={testId} className={cn("flex items-start gap-2 rounded-md p-3 text-sm text-fg-2", cls, className)}>
      <Icon size={20} aria-hidden className={cn("mt-px shrink-0", iconCls)} /><span>{children}</span>
    </p>
  );
};

export function queryFallback(
  q: { isPending: boolean; isError: boolean; error: unknown; fetchStatus: string; refetch: () => unknown },
  opts: { rows?: number; label?: string; message?: string; retry?: (() => void) | undefined; keepData?: boolean } = {},
): ReactNode | null {
  if (isPaused(q)) return <ErrorNote error={OFFLINE} retry={() => void q.refetch()} />;
  if (q.isPending) return <LoadingRows rows={opts.rows ?? 3} {...(opts.label ? { label: opts.label } : {})} />;
  if (q.isError && !opts.keepData) {
    return <ErrorNote error={q.error} message={opts.message} retry={opts.retry === undefined ? () => void q.refetch() : opts.retry} />;
  }
  return null;
}

export function useIntentMutation<TIn, TOut>(opts: {
  run: (input: TIn, options: { idempotencyKey: string }) => Promise<TOut>;
  invalidate: (input: TIn) => readonly QueryKey[];
  keyOf?: (input: TIn) => unknown;
  onMutate?: (input: TIn) => Promise<unknown> | void;
  onSuccess?: (result: TOut, input: TIn) => Promise<unknown> | void;
  onError?: (error: unknown, input: TIn) => Promise<unknown> | void;
}) {
  const qc = useQueryClient();
  const intents = useIntentKey();
  return useMutation({
    mutationFn: (input: TIn) => opts.run(input, { idempotencyKey: intents.keyFor(opts.keyOf ? opts.keyOf(input) : input) }),
    onSettled: async (_res, err, input) => {
      intents.settle(opts.keyOf ? opts.keyOf(input) : input, err);
      await invalidateAll(qc, opts.invalidate(input));
    },
    ...(opts.onMutate ? { onMutate: opts.onMutate } : {}),
    ...(opts.onSuccess ? { onSuccess: opts.onSuccess } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
}

export function useNoticeFocus(onNotice: (notice: ReturnNotice | null) => void) {
  const noticeRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [n, setN] = useState(0);
  useEffect(() => { if (n > 0) noticeRef.current?.focus(); }, [n]);
  const finish = useCallback((next: ReturnNotice) => { onNotice(next); setN((c) => c + 1); }, [onNotice]);
  const clear = useCallback(() => onNotice(null), [onNotice]);
  return { noticeRef, titleRef, finish, clear };
}

export function useLeave() {
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) setLeaving(false); };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
  const go = useCallback((url: string) => {
    const target = new URL(url, window.location.href);
    if (target.origin === window.location.origin) { router.push(`${target.pathname}${target.search}`); return; }
    setLeaving(true);
    window.location.assign(url);
  }, [router]);
  return { leaving, go };
}

export function useDisconnectFlow<T extends { id: string }>(opts: {
  run: (id: string, options: { idempotencyKey: string }) => Promise<T>;
  listKey: QueryKey; toastText: string; headingRef: RefObject<HTMLHeadingElement | null>; onDone: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const disconnected = useRef(false);
  const mutation = useIntentMutation<string, T>({
    run: opts.run, invalidate: () => [opts.listKey],
    onSuccess: (res) => {
      qc.setQueryData<T[]>(opts.listKey, (items) => items?.map((i) => (i.id === res.id ? res : i)));
      disconnected.current = true;
      opts.onDone();
      toast(opts.toastText, "info");
    },
  });
  const onCloseAutoFocus = (event: Event) => {
    if (!disconnected.current) return;
    disconnected.current = false;
    event.preventDefault();
    opts.headingRef.current?.focus();
  };
  return { mutation, onCloseAutoFocus };
}

export function ReturnBanner({ notice, noticeRef, titleRef, testId, canManage, staffError, onDismiss }: {
  notice: ReturnNotice; noticeRef: RefObject<HTMLDivElement | null>; titleRef: RefObject<HTMLHeadingElement | null>;
  testId: string; canManage: boolean; staffError: string; onDismiss: () => void;
}) {
  const key = notice.tone === "error" ? "danger" : notice.tone === "info" ? "muted" : "success";
  const { cls, icon: Icon, iconCls } = TONE_STYLE[key];
  const btnCls = "-m-2.5 inline-flex size-11 shrink-0 items-center justify-center rounded-pill text-muted " +
    "transition-quick hover:bg-inset hover:text-fg";
  return (
    <div ref={noticeRef} tabIndex={-1} role={notice.tone === "error" ? "alert" : "status"} data-testid={testId}
      className={cn("mb-4 flex items-start gap-3 rounded-md p-3 text-sm text-fg-2 outline-none", cls)}>
      <Icon size={20} aria-hidden className={cn("mt-px shrink-0", iconCls)} />
      <p className="flex-1">{canManage || notice.tone !== "error" ? notice.message : staffError}</p>
      <button type="button" aria-label="Dismiss" onClick={() => { onDismiss(); titleRef.current?.focus(); }} className={btnCls}>
        <X size={16} aria-hidden />
      </button>
    </div>
  );
}

export const ConnCard = ({ prefix, testId, icon: Icon, title, titleRef, description, children }: {
  prefix: string; testId: string; icon: typeof CheckCircle; title: string;
  titleRef: RefObject<HTMLHeadingElement | null>; description: string; children: ReactNode;
}) => (
  <Card aria-labelledby={`${prefix}-title`} data-testid={testId} className="mb-6">
    <CardHeader className="mb-3"><div className="min-w-0">
      <div className="flex items-center gap-2"><Icon size={20} aria-hidden className="text-muted" />
        <CardTitle id={`${prefix}-title`} ref={titleRef} tabIndex={-1} className="outline-none">{title}</CardTitle>
      </div>
      <CardDescription className="mt-1">{description}</CardDescription>
    </div></CardHeader>{children}
  </Card>
);

export const ConnRow = ({ rowId, testId, headingRef, name, status, statusTestId, actions, children }: {
  rowId: string; testId: string; headingRef: RefObject<HTMLHeadingElement | null>; name: string;
  status: StatusMeta; statusTestId: string; actions?: ReactNode; children: ReactNode;
}) => (
  <li aria-labelledby={`${rowId}-name`} data-testid={testId}
    className="flex flex-wrap items-start gap-3 px-4 py-4 sm:flex-nowrap lg:px-6">
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${rowId}-name`} ref={headingRef} tabIndex={-1} className="text-sm font-bold outline-none">{name}</h3>
        <StatusBadge meta={status} testId={statusTestId} />
      </div>{children}
    </div>{actions}
  </li>
);

/** Confirmation panel for a pending OAuth grant (CSRF protection: never connects until confirmed). */
export function ConfirmGrantPanel<TCancel>(p: {
  prefix: string; label: string; question: string; hint: string; confirmLabel: string;
  pendingKey: QueryKey; connectionsKey: QueryKey; confirmFn: () => Promise<unknown>; cancelFn: () => Promise<TCancel>;
  cancelNotice: (result: TCancel) => ReturnNotice; connectedMessage: string;
  errorNotice: (error: unknown) => ReturnNotice | null; isGrantChanged: (error: unknown) => boolean;
  onDone: (notice: ReturnNotice) => void; children?: ReactNode;
}) {
  const qc = useQueryClient();
  const settled = (n: ReturnNotice) => { qc.setQueryData(p.pendingKey, null); p.onDone(n); };
  const confirm = useMutation({
    mutationFn: p.confirmFn,
    onSuccess: () => settled({ tone: "success", message: p.connectedMessage }),
    onError: (err) => { const n = p.errorNotice(err); if (n && p.isGrantChanged(err)) p.onDone(n); else if (n) settled(n); },
    onSettled: () => invalidateAll(qc, [p.pendingKey, p.connectionsKey]),
  });
  const cancel = useMutation({ mutationFn: p.cancelFn, onSuccess: (r) => settled(p.cancelNotice(r)) });
  const busy = confirm.isPending || cancel.isPending;
  const error = confirm.isError ? confirm.error : cancel.isError ? cancel.error : null;
  return (
    <div role="region" aria-labelledby={`${p.prefix}-confirm-label`} aria-describedby={`${p.prefix}-confirm-hint`}
      data-testid={`${p.prefix}-confirm`} className="mb-4 rounded-md bg-inset p-4">
      <p id={`${p.prefix}-confirm-label`} className="text-xs font-medium text-meta">{p.label}</p>
      <h3 className="mt-1 text-sm font-bold break-words text-fg" data-testid={`${p.prefix}-confirm-question`}>{p.question}</h3>
      <p id={`${p.prefix}-confirm-hint`} className="mt-1 text-sm text-fg-2">{p.hint}</p>{p.children}
      {error ? <div className="mt-3"><ErrorNote error={error} /></div> : null}
      <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="ghost" onClick={() => cancel.mutate()} disabled={busy} aria-busy={cancel.isPending}>
          {cancel.isPending ? "Cancelling…" : "Cancel"}
        </Button>
        <Button onClick={() => confirm.mutate()} disabled={busy} aria-busy={confirm.isPending}>
          <Plug aria-hidden />{confirm.isPending ? "Connecting…" : p.confirmLabel}
        </Button>
      </div>
    </div>
  );
}

export const ActionDialog = (p: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
  bullets: readonly string[]; listTestId?: string; error?: ReactNode; cancelLabel: string;
  confirmLabel: string; busyLabel: string; confirmVariant?: ComponentProps<typeof Button>["variant"];
  confirmIcon?: ReactNode; busy: boolean; onConfirm: () => void; onCloseAutoFocus?: (event: Event) => void;
}) => (
  <Dialog open={p.open} onOpenChange={(next) => { if (!p.busy) p.onOpenChange(next); }}>
    {p.open ? (
      <DialogContent title={p.title} description={p.description} onCloseAutoFocus={p.onCloseAutoFocus}>
        <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-fg-2" data-testid={p.listTestId}>
          {p.bullets.map((line) => <li key={line}>{line}</li>)}
        </ul>
        {p.error ? <div className="mb-4">{p.error}</div> : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <DialogClose asChild><Button variant="ghost" disabled={p.busy}>{p.cancelLabel}</Button></DialogClose>
          <Button variant={p.confirmVariant} onClick={p.onConfirm} disabled={p.busy} aria-busy={p.busy}>
            {p.confirmIcon}{p.busy ? p.busyLabel : p.confirmLabel}
          </Button>
        </div>
      </DialogContent>
    ) : null}
  </Dialog>
);
