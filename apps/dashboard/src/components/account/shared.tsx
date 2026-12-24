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
import { EmptyState, ErrorNote, LoadingRows } from "@/components/ui/states";
import { useClearToasts, useToast } from "@/components/ui/toast";
import { ApiError, defaultMessage, isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import type { ReturnNotice } from "@/lib/calendar-sync";
import { useIntentKey, type IntentKeys } from "@/lib/intent-key";
import { useKeys } from "@/lib/queries";
import { formatDay, formatTime } from "@/lib/time";
import { cn } from "@/lib/utils";

export const OFFLINE = new ApiError("network", defaultMessage("network"));
export const LINK_CLS = "inline-flex min-h-11 items-center font-bold text-accent-ink underline-offset-4 hover:underline";
export const ACTION_ROW = "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end";
export const ROW_ACTIONS = "flex w-full flex-wrap gap-2 sm:w-auto sm:flex-nowrap sm:justify-end";
export const isPaused = (q: { isPending: boolean; fetchStatus: string }) => q.isPending && q.fetchStatus === "paused";
export const describeIds = (...ids: (string | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;
export const invalidateAll = (qc: ReturnType<typeof useQueryClient>, list: readonly QueryKey[]) =>
  Promise.allSettled(list.map((queryKey) => qc.invalidateQueries({ queryKey })));
export const useWriteEnv = () => ({
  api: useApi(), qc: useQueryClient(), keys: useKeys().keys, toast: useToast(), clearToasts: useClearToasts(), intents: useIntentKey(),
});
export interface StatusMeta { label: string; tone: "success" | "warn" | "neutral"; icon: typeof CheckCircle }
export const CONN_STATUS = {
  active: { label: "Connected", tone: "success", icon: CheckCircle },
  reauthorize: { label: "Reconnect needed", tone: "warn", icon: WarningCircle },
  disconnecting: { label: "Disconnecting", tone: "neutral", icon: Clock },
} as const satisfies Record<string, StatusMeta>;
const TONE_STYLE = {
  success: ["bg-success-tint", CheckCircle, "text-success"], info: ["bg-info-tint", Info, "text-info"],
  warn: ["bg-warn-tint", WarningCircle, "text-warn"], danger: ["bg-danger-tint", WarningCircle, "text-danger"],
  muted: ["bg-inset", Info, "text-muted"],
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
    "inline-flex min-h-11 items-center gap-2 rounded-pill px-3 text-sm font-bold text-muted hover:bg-tray hover:text-fg", className,
  )}><ArrowLeft size={16} aria-hidden /> {label}</Link>
);
export const SplitPane = ({ list, detail, listCls, detailCls }: {
  list: ReactNode; detail: ReactNode; listCls?: string; detailCls?: string;
}) => (
  <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(320px,400px)_minmax(0,1fr)]">
    <div className={listCls}>{list}</div><div className={detailCls}>{detail}</div>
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
    <p className="font-bold text-fg">{title}</p><p className="max-w-64 text-sm text-muted">{body}</p>
  </div>
);
export const FactList = ({ rows, testId, receiptId, className, rowCls, dtCls, ddCls }: {
  rows: readonly [string, ReactNode, string?][]; testId?: string; receiptId?: string;
  className?: string; rowCls?: string; dtCls?: string; ddCls?: string;
}) => (
  <dl data-testid={testId} data-receipt={receiptId} className={className}>
    {rows.map(([label, value, id]) => (
      <div key={id ?? label} className={rowCls ?? "py-2 first:pt-0 last:pb-0"}>
        <dt className={dtCls ?? "text-xs font-semibold text-meta"}>{label}</dt>
        <dd className={ddCls ?? "text-sm text-fg-2"} data-testid={id}>{value}</dd>
      </div>
    ))}
  </dl>
);
export const Warning = ({ testId, children }: { testId: string; children: string }) => (
  <p className="flex items-start gap-1.5 text-xs text-fg-2" data-testid={testId}>
    <WarningCircle size={16} aria-hidden className="mt-px shrink-0 text-warn" /><span>{children}</span>
  </p>
);
export const WarnNote = ({ className, ...props }: ComponentProps<"div">) => (
  <div role="status" className={cn("rounded-sm bg-warn-tint p-3 text-sm text-fg-2", className)} {...props} />
);
export const NoticeStrip = ({ tone, role, testId, className, children }: {
  tone: keyof typeof TONE_STYLE; role?: "alert" | "status"; testId?: string; className?: string; children: ReactNode;
}) => {
  const [cls, Icon, iconCls] = TONE_STYLE[tone];
  return (
    <p role={role} data-testid={testId} className={cn("flex items-start gap-2 rounded-md p-3 text-sm text-fg-2", cls, className)}>
      <Icon size={20} aria-hidden className={cn("mt-px shrink-0", iconCls)} /><span>{children}</span>
    </p>
  );
};
export const ActionButton = ({ busy, disabled, busyLabel, label, icon, children, ...props }:
  Omit<ComponentProps<typeof Button>, "children"> & {
    busy: boolean; busyLabel: string; label: string; icon?: ReactNode; children?: ReactNode;
  }) => (
  <Button disabled={disabled ?? busy} aria-busy={busy} {...props}>{icon}{busy ? busyLabel : label}{children}</Button>
);
export const AccessOrError = ({ error, forbidden, missing, retry }: {
  error: unknown; forbidden: [string, string]; missing: [string, string]; retry: () => void;
}) => isApiError(error, "forbidden") ? <EmptyState title={forbidden[0]}>{forbidden[1]}</EmptyState>
  : isApiError(error, "not_found") ? <EmptyState title={missing[0]}>{missing[1]}</EmptyState>
    : <ErrorNote error={error} retry={retry} />;
export const ConnList = ({ label, border = "border-t", children }: { label: string; border?: string; children: ReactNode }) => (
  <ul className={cn("-mx-4 divide-y divide-border-soft border-border-soft lg:-mx-6", border)} aria-label={label}>{children}</ul>
);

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
  /** Keys that outlive the screen, so a retry after coming back is still the same request. */
  intents?: IntentKeys;
  /** Fail at once while offline instead of sending later, when the person may have changed their mind. */
  failOffline?: boolean;
}) {
  const [qc, own] = [useQueryClient(), useIntentKey()], intents = opts.intents ?? own;
  const key = (input: TIn) => (opts.keyOf ? opts.keyOf(input) : input);
  return useMutation({
    mutationFn: (input: TIn) => opts.run(input, { idempotencyKey: intents.keyFor(key(input)) }),
    ...(opts.failOffline ? { networkMode: "always" as const } : {}),
    onSettled: async (_res, err, input) => { intents.settle(key(input), err); await invalidateAll(qc, opts.invalidate(input)); },
    ...(opts.onMutate ? { onMutate: opts.onMutate } : {}),
    ...(opts.onSuccess ? { onSuccess: opts.onSuccess } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
}
export function useNoticeFocus(onNotice: (notice: ReturnNotice | null) => void) {
  const [noticeRef, titleRef] = [useRef<HTMLDivElement>(null), useRef<HTMLHeadingElement>(null)];
  const [n, setN] = useState(0);
  useEffect(() => { if (n > 0) noticeRef.current?.focus(); }, [n]);
  const finish = useCallback((next: ReturnNotice) => { onNotice(next); setN((c) => c + 1); }, [onNotice]);
  const clear = useCallback(() => onNotice(null), [onNotice]);
  return { noticeRef, titleRef, finish, clear };
}
export function useLeave() {
  const [router, [leaving, setLeaving]] = [useRouter(), useState(false)];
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
  const [qc, toast, disconnected] = [useQueryClient(), useToast(), useRef(false)];
  const mutation = useIntentMutation<string, T>({
    run: opts.run, invalidate: () => [opts.listKey],
    onSuccess: (res) => {
      qc.setQueryData<T[]>(opts.listKey, (items) => items?.map((i) => (i.id === res.id ? res : i)));
      disconnected.current = true; opts.onDone(); toast(opts.toastText, "info");
    },
  });
  const onCloseAutoFocus = (event: Event) => {
    if (!disconnected.current) return;
    disconnected.current = false; event.preventDefault(); opts.headingRef.current?.focus();
  };
  return { mutation, onCloseAutoFocus };
}
export function ReturnBanner({ notice, noticeRef, titleRef, testId, canManage, staffError, onDismiss }: {
  notice: ReturnNotice; noticeRef: RefObject<HTMLDivElement | null>; titleRef: RefObject<HTMLHeadingElement | null>;
  testId: string; canManage: boolean; staffError: string; onDismiss: () => void;
}) {
  const [cls, Icon, iconCls] = TONE_STYLE[notice.tone === "error" ? "danger" : notice.tone === "info" ? "muted" : "success"];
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
export const ConnRow = ({ rowId, testId, headingRef, name, status: { icon: Icon, label, tone }, statusTestId, actions, children }: {
  rowId: string; testId: string; headingRef: RefObject<HTMLHeadingElement | null>; name: string;
  status: StatusMeta; statusTestId: string; actions?: ReactNode; children: ReactNode;
}) => (
  <li aria-labelledby={`${rowId}-name`} data-testid={testId}
    className="flex flex-wrap items-start gap-3 px-4 py-4 sm:flex-nowrap lg:px-6">
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${rowId}-name`} ref={headingRef} tabIndex={-1} className="text-sm font-bold outline-none">{name}</h3>
        <Badge tone={tone} data-testid={statusTestId}><Icon aria-hidden />{label}</Badge>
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
  const [busy, error] = [confirm.isPending || cancel.isPending, confirm.isError ? confirm.error : cancel.isError ? cancel.error : null];
  return (
    <div role="region" aria-labelledby={`${p.prefix}-confirm-label`} aria-describedby={`${p.prefix}-confirm-hint`}
      data-testid={`${p.prefix}-confirm`} className="mb-4 rounded-md bg-inset p-4">
      <p id={`${p.prefix}-confirm-label`} className="text-xs font-medium text-meta">{p.label}</p>
      <h3 className="mt-1 text-sm font-bold break-words text-fg" data-testid={`${p.prefix}-confirm-question`}>{p.question}</h3>
      <p id={`${p.prefix}-confirm-hint`} className="mt-1 text-sm text-fg-2">{p.hint}</p>{p.children}
      {error ? <div className="mt-3"><ErrorNote error={error} /></div> : null}
      <div className={cn("mt-3", ACTION_ROW)}>
        <ActionButton variant="ghost" busy={cancel.isPending} disabled={busy} label="Cancel" busyLabel="Cancelling…"
          onClick={() => cancel.mutate()} />
        <ActionButton busy={confirm.isPending} disabled={busy} label={p.confirmLabel} busyLabel="Connecting…"
          icon={<Plug aria-hidden />} onClick={() => confirm.mutate()} />
      </div>
    </div>
  );
}
export const ActionDialog = (p: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description: string;
  bullets: readonly string[]; listTestId?: string; error?: ReactNode; cancelLabel?: string;
  confirmLabel?: string; busyLabel?: string; confirmVariant?: ComponentProps<typeof Button>["variant"];
  confirmIcon?: ReactNode; busy: boolean; onConfirm: () => void; onCloseAutoFocus?: (event: Event) => void;
}) => (
  <Dialog open={p.open} onOpenChange={(next) => { if (!p.busy) p.onOpenChange(next); }}>
    {p.open ? (
      <DialogContent title={p.title} description={p.description} onCloseAutoFocus={p.onCloseAutoFocus}>
        <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-fg-2" data-testid={p.listTestId}>
          {p.bullets.map((line) => <li key={line}>{line}</li>)}
        </ul>
        {p.error ? <div className="mb-4">{p.error}</div> : null}
        <div className={ACTION_ROW}>
          <DialogClose asChild><Button variant="ghost" disabled={p.busy}>{p.cancelLabel ?? "Keep connected"}</Button></DialogClose>
          <ActionButton variant={p.confirmVariant ?? "danger"} busy={p.busy} label={p.confirmLabel ?? "Disconnect"}
            busyLabel={p.busyLabel ?? "Disconnecting…"} icon={p.confirmIcon} onClick={p.onConfirm} />
        </div>
      </DialogContent>
    ) : null}
  </Dialog>
);
