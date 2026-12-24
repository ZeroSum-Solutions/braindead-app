"use client";

import { ArrowLeft, Info, MagnifyingGlass, Play, Prohibit, SealCheck, Warning, WarningCircle } from "@phosphor-icons/react";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { CURRENCIES, currencyLabel, isActiveCurrencyCode, isCurrencyCode } from "@zs/contracts";
import Link from "next/link";
import { useEffect, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/toast";
import { CALENDAR_UNAVAILABLE, defaultMessage, isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { useIntentKey } from "@/lib/intent-key";
import { useKeys } from "@/lib/queries";
import { useSession } from "@/lib/session";
import { singleFlight } from "@/lib/single-flight";
import { formatDay, formatTime } from "@/lib/time";
import { cn, formatPhone } from "@/lib/utils";

type Tone = "neutral" | "info" | "success" | "danger" | "warn" | "accent";
type Req = { idempotencyKey: string };
type FieldBase = {
  id: string; label: string; labelCls?: string | undefined; wrapCls?: string | undefined;
  hint?: ReactNode; error?: string | undefined; invalid?: boolean | undefined;
};
type KillSw = {
  note: string; setNote: (v: string) => void; busy: boolean;
  stop: { isPending: boolean; run: (v: { note?: string }) => void };
  resume: { isPending: boolean; run: (v: void) => void };
};
type QueryLike<T> = {
  isPending: boolean; isError: boolean; fetchStatus: string; error: unknown; refetch: () => unknown; data: T | undefined;
};

export const LIST_CLS = "divide-y divide-border-soft", ROW_CLS = "py-3 first:pt-0 last:pb-0";
export const META_CLS = "text-xs text-meta", MUTED_CLS = "text-sm text-muted";
export const FLEX_WRAP = "flex flex-wrap items-center gap-2", SEC_DIV = "space-y-2 border-t border-border-soft pt-4";

export const when = (iso: string, z: string) => `${formatDay(iso, z)}, ${formatTime(iso, z)}`;
export const atTime = (iso: string, z: string) => `${formatDay(iso, z)} at ${formatTime(iso, z)}`;
export const waitingOffline = (q: { isPending: boolean; fetchStatus: string }) => q.isPending && q.fetchStatus === "paused";
export const isConflict = (e: unknown, r: string) => isApiError(e, "conflict") && e.reason === r;
export const focusId = (id: string) => document.getElementById(id)?.focus();
export const firstError = (...ms: { isError: boolean; error: unknown }[]) => ms.find((m) => m.isError)?.error ?? null;
export const nameOf = (c: { displayName?: string | null; email?: string | null } | null | undefined, fb: string) =>
  c?.displayName ?? c?.email ?? fb;
export const toggleSet = (prev: ReadonlySet<string>, id: string) => {
  const next = new Set(prev);
  if (!next.delete(id)) next.add(id);
  return next;
};
export const useUserId = () => {
  const { session } = useSession();
  return session.status === "signed_in" ? session.userId : null;
};
export function useEnv() {
  const api = useApi(), qc = useQueryClient(), { keys } = useKeys(), toast = useToast();
  const inv = (...list: QueryKey[]) => Promise.all(list.map((queryKey) => qc.invalidateQueries({ queryKey })));
  return { api, qc, keys, toast, inv };
}
export function useOpenItem() {
  const [cur, setCur] = useState<{ id: string; open: boolean } | null>(null);
  return { cur, show: (id: string) => setCur({ id, open: true }), onOpenChange: (o: boolean) => setCur((s) => s && { ...s, open: o }) };
}
export function useIntentMutation<D, V = void>(o: {
  fn: (v: V, req: Req) => Promise<D>; intentOf?: (v: V) => unknown;
  onSettled?: (d: D | undefined, e: unknown, v: V) => unknown;
  onSuccess?: (d: D, v: V) => unknown; onError?: (e: unknown, v: V) => unknown;
}) {
  const intents = useIntentKey(), [once] = useState(singleFlight), keyOf = (v: V) => (o.intentOf ? o.intentOf(v) : v);
  const mut = useMutation({
    mutationFn: (v: V) => o.fn(v, { idempotencyKey: intents.keyFor(keyOf(v)) }),
    onSettled: (d, e, v) => { intents.settle(keyOf(v), e); return o.onSettled?.(d, e, v); },
    ...(o.onSuccess ? { onSuccess: o.onSuccess } : {}), ...(o.onError ? { onError: o.onError } : {}),
  });
  return { ...mut, run: (v: V) => { once(() => mut.mutateAsync(v)); } };
}
export function useKillSwitch<S>(o: {
  kill: (input: { note?: string }, req: Req) => Promise<S>; resume: (req: Req) => Promise<S>;
  onSettled: () => unknown; onStopped: (s: S) => void; onResumed: (s: S) => void;
}) {
  const [note, setNote] = useState("");
  const stop = useIntentMutation({ fn: o.kill, onSettled: o.onSettled, onSuccess: (s) => { setNote(""); o.onStopped(s); } });
  const resume = useIntentMutation({
    fn: (_: void, req) => o.resume(req), intentOf: () => "resume", onSettled: o.onSettled, onSuccess: o.onResumed,
  });
  return { note, setNote, stop, resume, busy: stop.isPending || resume.isPending };
}
export function useResetOnOpen(open: boolean, reset: () => void) {
  const ref = useRef(reset);
  useEffect(() => { ref.current = reset; });
  useEffect(() => { if (open) ref.current(); }, [open]);
}
export const OfflineNote = () => <ErrorNote error={null} message={defaultMessage("network")} />;
/** `lead` says what failed where no heading does. */
export const SlotsError = ({ error, retry, lead }: { error: unknown; retry: () => void; lead?: string }) =>
  isApiError(error, "forbidden") ? <ErrorNote error={error} message={CALENDAR_UNAVAILABLE} />
    : <ErrorNote error={error} retry={retry} message={lead && `${lead} ${isApiError(error) ? error.message : defaultMessage("server")}`} />;
export const ErrAlert = ({ error, cls = "mb-4" }: { error: unknown; cls?: string }) =>
  error ? <div className={cls}><ErrorNote error={error} /></div> : null;
export const BackLink = ({ href = "/customers", label = "Customers" }: { href?: string; label?: string }) => (
  <Link href={href} className="-ml-2 mb-3 inline-flex min-h-11 items-center gap-2 rounded-sm px-2 text-sm font-medium text-muted
    hover:text-fg"><ArrowLeft size={16} aria-hidden /> {label}</Link>);
export const DialogActions = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn("flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end", className)}>{children}</div>);
export const FormDialog = (p: {
  open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: ReactNode; onSubmit: (e: FormEvent) => void;
  cancelLabel?: string; submitLabel: string; submitDisabled?: boolean; busy?: boolean;
  submitDescribedBy?: string | undefined; children: ReactNode;
}) => (
  <Dialog open={p.open} onOpenChange={p.onOpenChange}><DialogContent title={p.title} description={p.description}>
    <form onSubmit={p.onSubmit} noValidate className="space-y-4">{p.children}
      <DialogActions>
        <Button type="button" variant="ghost" onClick={() => p.onOpenChange(false)}>{p.cancelLabel ?? "Cancel"}</Button>
        <Button type="submit" disabled={p.submitDisabled} aria-busy={p.busy} aria-describedby={p.submitDescribedBy}>
          {p.submitLabel}</Button></DialogActions>
    </form></DialogContent></Dialog>);
const NOTICE = {
  accent: ["bg-accent-tint text-fg", Info, "text-accent"], warn: ["bg-warn-tint text-fg-2", Warning, "text-warn"],
  "warn-circle": ["bg-warn-tint text-fg", WarningCircle, "text-warn"], success: ["bg-success-tint text-fg-2", SealCheck, "text-success"],
} as const;
export const Notice = (p: {
  tone?: keyof typeof NOTICE; icon?: typeof Info; role?: "status" | "alert"; testId?: string; className?: string; children: ReactNode;
}) => {
  const [cls, DefaultIcon, iconCls] = NOTICE[p.tone ?? "accent"], Icon = p.icon ?? DefaultIcon;
  return <div role={p.role} data-testid={p.testId} className={cn("flex items-start gap-3 rounded-md p-3 text-sm", cls, p.className)}>
    <Icon size={20} aria-hidden className={cn("mt-px shrink-0", iconCls)} /><div className="min-w-0">{p.children}</div></div>;
};
export const DetailRow = ({ term, children }: { term: string; children: ReactNode }) => (
  <div><dt className={META_CLS}>{term}</dt><dd className="text-fg">{children}</dd></div>);
export const FieldHint = ({ id, invalid, children }: { id: string; invalid?: boolean | undefined; children: ReactNode }) => (
  <p id={id} className={cn("mt-1 text-xs", invalid ? "text-danger" : "text-meta")}>{children}</p>);
const fieldWrap = (p: FieldBase, control: ReactNode) => (
  <div className={p.wrapCls}><Label htmlFor={p.id} className={p.labelCls}>{p.label}</Label>{control}
    {p.error ? <p id={`${p.id}-error`} className="mt-1 text-xs text-danger">{p.error}</p> : p.hint}</div>);
export const TextField = ({ id, label, labelCls, wrapCls, hint, error, invalid, ...p }: FieldBase & ComponentProps<"input">) =>
  fieldWrap({ id, label, labelCls, wrapCls, hint, error, invalid }, <Input id={id}
    aria-invalid={invalid || Boolean(error) || undefined} aria-describedby={p["aria-describedby"] ?? (error ? `${id}-error` : undefined)}
    {...p} />);
export const AreaField = ({ id, label, labelCls, wrapCls, hint, error, invalid, ...p }: FieldBase & ComponentProps<"textarea">) =>
  fieldWrap({ id, label, labelCls, wrapCls, hint, error, invalid }, <Textarea id={id}
    aria-invalid={invalid || Boolean(error) || undefined} aria-describedby={p["aria-describedby"] ?? (error ? `${id}-error` : undefined)}
    {...p} />);
export const SelectField = (p: FieldBase & {
  value: string; options: readonly [string, string][]; onChange: (v: string) => void;
  disabled?: boolean | undefined; className?: string; describedBy?: string | undefined; extra?: ReactNode;
}) => fieldWrap(p, <Select id={p.id} className={p.className} value={p.value} disabled={p.disabled} aria-invalid={p.invalid || undefined}
  aria-describedby={p.describedBy} onChange={(e) => p.onChange(e.target.value)}>
  {p.extra}{p.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>);
export function QueryBody<T>(p: {
  query: QueryLike<T>; rows?: number; label?: string; offline?: boolean; children: (data: T) => ReactNode;
}) {
  if (p.offline && waitingOffline(p.query)) return <OfflineNote />;
  if (p.query.isPending) return <LoadingRows rows={p.rows ?? 2} {...(p.label ? { label: p.label } : {})} />;
  if (p.query.isError) return <ErrorNote error={p.query.error} retry={() => void p.query.refetch()} />;
  return p.children(p.query.data as T);
}
export const ContactSummary = ({ contact: c, size = "md" }: {
  contact: { displayName: string | null; email: string | null; phone: string | null }; size?: "sm" | "md";
}) => (
  <><Avatar name={c.displayName ?? c.email} size={size} />
    <span className="min-w-0 flex-1">
      <span className={cn("block truncate text-body text-fg", size === "sm" ? "font-semibold" : "font-bold")}>
        {c.displayName ?? "Unnamed customer"}</span>
      <span className="block truncate text-caption text-muted">{c.email ?? formatPhone(c.phone)}</span>
    </span></>
);
export const SearchInput = (p: {
  id: string; label?: string; value: string; onChange: (v: string) => void;
  disabled?: boolean; describedBy?: string; autoComplete?: string;
}) => (
  <div className="relative">
    <MagnifyingGlass size={20} aria-hidden className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-meta" />
    {p.label ? <label htmlFor={p.id} className="sr-only">{p.label}</label> : null}
    <Input id={p.id} type="search" autoComplete={p.autoComplete} aria-describedby={p.describedBy}
      placeholder="Search by name, email or phone" className="pl-10" disabled={p.disabled}
      value={p.value} onChange={(e) => p.onChange(e.target.value)} /></div>);
export const ToggleRow = (p: {
  id: string; label: string; help: string; helpId: string; checked: boolean;
  onCheckedChange: (n: boolean) => void; disabled?: boolean; busy?: boolean; extraDescribedBy?: string | undefined;
}) => (
  <div className="flex items-center justify-between gap-4"><div className="min-w-0">
    <Label htmlFor={p.id} className="mb-0">{p.label}</Label><p id={p.helpId} className={META_CLS}>{p.help}</p></div>
    <Switch id={p.id} checked={p.checked} onCheckedChange={p.onCheckedChange} disabled={p.disabled} aria-busy={p.busy}
      aria-describedby={p.extraDescribedBy ? `${p.helpId} ${p.extraDescribedBy}` : p.helpId} /></div>);
export const ExpandButton = (p: { open: boolean; controls: string | undefined; onToggle: () => void; children: ReactNode }) => (
  <Button variant="ghost" className="mt-1 -ml-3 px-3" aria-expanded={p.open} aria-controls={p.controls} onClick={p.onToggle}>
    {p.children}</Button>);
export const TitledCard = (p: {
  id: string; title: ReactNode; titleCls?: string; headerCls?: string; description?: ReactNode;
  descTestId?: string; action?: ReactNode; testId?: string; children: ReactNode;
}) => (
  <Card aria-labelledby={p.id} data-testid={p.testId}><CardHeader className={p.headerCls}>
    <div><CardTitle id={p.id} className={p.titleCls}>{p.title}</CardTitle>
      {p.description ? <CardDescription data-testid={p.descTestId}>{p.description}</CardDescription> : null}</div>
    {p.action}</CardHeader>{p.children}</Card>);
export const AgentCard = (p: {
  icon: typeof Info; title: string; titleId: string; badge: { label: string; tone: Tone } | null;
  stateTestId: string; description: string; testId: string; children: ReactNode;
}) => {
  const Icon = p.icon;
  return <Card aria-labelledby={p.titleId} data-testid={p.testId}><CardHeader><div className="min-w-0">
    <div className={FLEX_WRAP}><Icon size={20} aria-hidden className="text-muted" /><CardTitle id={p.titleId}>{p.title}</CardTitle>
      <span aria-live="polite">
        {p.badge ? <Badge tone={p.badge.tone} data-testid={p.stateTestId}>{p.badge.label}</Badge> : null}</span></div>
    <CardDescription className="mt-1">{p.description}</CardDescription></div></CardHeader>{p.children}</Card>;
};
export const StatusRow = (p: {
  badge: { tone: Tone; label: string }; title: ReactNode; body?: ReactNode; meta?: ReactNode; open?: boolean;
  controls?: string | undefined; onToggle?: () => void; toggleLabel?: ReactNode; detail?: ReactNode; data?: Record<string, string>;
}) => (
  <li className={ROW_CLS} {...p.data}>
    <div className={FLEX_WRAP}><Badge tone={p.badge.tone}>{p.badge.label}</Badge>{p.title}</div>{p.body}{p.meta}
    {p.onToggle ? <ExpandButton open={Boolean(p.open)} controls={p.controls} onToggle={p.onToggle}>{p.toggleLabel}</ExpandButton> : null}
    {p.open ? p.detail : null}</li>);
export const RunNowSection = (p: {
  canRun: boolean; pending: boolean; onRun: () => void; helpId: string; help: string;
  reasonId: string; reason: string; srSuffix?: string; error?: unknown;
}) => (
  <div className={SEC_DIV}><Button variant="secondary" onClick={p.onRun} disabled={!p.canRun || p.pending} aria-busy={p.pending}
    aria-describedby={p.canRun ? p.helpId : p.reasonId}>
    Run now{p.srSuffix ? <span className="sr-only">: {p.srSuffix}</span> : null}</Button>
    {p.canRun ? <p id={p.helpId} className={META_CLS}>{p.help}</p> : <DisabledReason id={p.reasonId}>{p.reason}</DisabledReason>}
    {p.error ? <ErrorNote error={p.error} /> : null}</div>);
export function KillControls(p: {
  killed: boolean; canManage: boolean; sw: KillSw; noteId: string; stopLabel: string; resumeLabel: string;
  resumeReasonId: string; resumeReason: string; stopHelpId?: string; stopHelp?: string;
}) {
  const { sw } = p;
  if (p.killed) return <div className="space-y-2">
    <Button variant={p.canManage ? "primary" : "secondary"} onClick={() => sw.resume.run(undefined)}
      disabled={!p.canManage || sw.busy} aria-busy={sw.resume.isPending}
      aria-describedby={p.canManage ? undefined : p.resumeReasonId}><Play aria-hidden />{p.resumeLabel}</Button>
    {p.canManage ? null : <DisabledReason id={p.resumeReasonId}>{p.resumeReason}</DisabledReason>}</div>;
  const onStop = (e: FormEvent) => { e.preventDefault(); const t = sw.note.trim(); sw.stop.run(t ? { note: t } : {}); };
  return <form className="space-y-2" noValidate onSubmit={onStop}>
    <TextField id={p.noteId} label="Note for the team (optional)" maxLength={500}
      value={sw.note} onChange={(e) => sw.setNote(e.target.value)} placeholder="Why you stopped it" />
    <Button type="submit" variant="danger-outline" disabled={sw.busy} aria-busy={sw.stop.isPending} aria-describedby={p.stopHelpId}>
      <Prohibit aria-hidden />{p.stopLabel}</Button>
    {p.stopHelp && p.stopHelpId ? <p id={p.stopHelpId} className={META_CLS}>{p.stopHelp}</p> : null}</form>;
}
export function CurrencyFields(p: {
  prefix: string; amountLabel: string; amount: string; currency: string; currencyPending: boolean;
  unsupported?: boolean; readOnly?: boolean; disabled?: boolean; amountInvalid?: boolean;
  currencyInvalid?: boolean; amountDescribedBy: string; currencyDescribedBy?: string | undefined;
  onAmount: (v: string) => void; onCurrency: (v: string) => void; problem: string | null;
}) {
  const options = CURRENCIES.filter((c) => isActiveCurrencyCode(c.code) || (p.unsupported && c.code === p.currency))
    .map((c): [string, string] => [c.code, currencyLabel(c.code)]);
  return <>
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,11rem)] gap-3">
      <TextField id={`${p.prefix}-amount`} label={p.amountLabel} inputMode="decimal" placeholder="1250" value={p.amount}
        readOnly={p.readOnly} invalid={p.amountInvalid} aria-describedby={p.amountDescribedBy}
        onChange={(e) => p.onAmount(e.target.value)} />
      <SelectField id={`${p.prefix}-currency`} label="Currency" className="w-full" value={p.currencyPending ? "" : p.currency}
        disabled={p.disabled} invalid={p.currencyInvalid} describedBy={p.currencyDescribedBy} options={options} onChange={p.onCurrency}
        extra={<>{p.currencyPending ? <option value="" disabled>Choose a currency</option> : null}
          {p.unsupported && !isCurrencyCode(p.currency) ? <option value={p.currency}>{p.currency} · not supported</option> : null}</>} />
    </div>
    {p.problem ? <p id={`${p.prefix}-problem`} role="alert" className="-mt-2 text-sm text-danger">{p.problem}</p> : null}
    <p id={`${p.prefix}-help`} className={p.problem ? META_CLS : "-mt-2 text-xs text-meta"}>
      Leave the value empty if it is not known yet.</p></>;
}
