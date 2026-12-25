"use client";

import { CheckCircle, Info, WarningCircle, X } from "@phosphor-icons/react";
import { usePathname, useSearchParams } from "next/navigation";
import {
  createContext, Suspense, useCallback, useContext, useEffect, useId,
  useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode,
} from "react";
import { isEnded, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

type Tone = "success" | "info" | "danger";
export interface ToastItem { id: number; tone: Tone; message: string; sheet: string | null; topic?: string; keepOnNavigate?: boolean }
type ToastOptions = { topic?: string; keepOnNavigate?: boolean };

export const TOAST_MS = 10_000;
export const MAX_TOASTS = 2;
const capFor = (sheet: string | null, phone: boolean) => (sheet === null && !phone ? MAX_TOASTS : 1);
const sticky = (item: ToastItem) => item.tone === "danger";

export function shownToasts(items: readonly ToastItem[], sheet: string | null, phone = false) {
  const here = items.filter((item) => item.sheet === sheet);
  const older = here.slice(0, -1).reverse();
  const picked = [...here.slice(-1), ...older.filter(sticky), ...older.filter((i) => !sticky(i))].slice(0, capFor(sheet, phone));
  const toasts = here.filter((item) => picked.includes(item));
  return { toasts, waiting: here.length - toasts.length };
}
const capped = (items: ToastItem[], sheet: string | null, phone: boolean) => {
  const { toasts } = shownToasts(items, sheet, phone);
  return items.filter((i) => i.sheet !== sheet || sticky(i) || toasts.includes(i));
};
export const addToast = (items: readonly ToastItem[], next: ToastItem, phone = false) => capped([
  ...items.filter((i) =>
    !(next.topic !== undefined && i.topic === next.topic) &&
    !(i.sheet === next.sheet && i.message === next.message && i.tone === next.tone)),
  next,
], next.sheet, phone);
export const clearTopic = (items: readonly ToastItem[], topic: string) => items.filter((i) => i.topic !== topic);
export const pageKey = (pathname: string, search: string) => (search ? `${pathname}?${search}` : pathname);
export const afterRouteChange = (items: readonly ToastItem[]) =>
  items.filter((i) => i.keepOnNavigate).map(({ keepOnNavigate: _, ...i }) => i);
export const afterSheetOpened = (items: readonly ToastItem[]) => items.filter((i) => i.sheet !== null || sticky(i));
export const afterSheetClosed = (items: readonly ToastItem[], sheet: string, under: string | null, phone = false) =>
  capped(items.map((i) => (i.sheet === sheet ? { ...i, sheet: under } : i)), under, phone);
export const afterScreenChange = (items: readonly ToastItem[], phone: boolean) => capped([...items], null, phone);

const PHONE = "(width < 40rem)";
const isPhone = () => !!window.matchMedia?.(PHONE).matches;
const watchPhone = (change: () => void) => {
  const query = window.matchMedia?.(PHONE);
  query?.addEventListener("change", change);
  return () => query?.removeEventListener("change", change);
};

type Push = (message: string, tone?: Tone, options?: ToastOptions) => void;
interface ToastState {
  items: ToastItem[]; dismiss: (id: number) => void; clear: (topic: string) => void;
  openSheet: (sheet: string) => void; closeSheet: (sheet: string) => void;
}
const ToastContext = createContext<Push | null>(null);
const ToastStateContext = createContext<ToastState | null>(null);
const ICONS = { success: CheckCircle, danger: WarningCircle, info: Info } as const;
const TOAST_BOX = "pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-lg bg-ink py-1 pr-1 pl-4 " +
  "text-sm font-semibold text-ink-on shadow-raised animate-enter";
const DOCK = "pointer-events-none fixed inset-x-0 bottom-[calc(var(--tabbar-height)+env(safe-area-inset-bottom)+12px)] z-[60] " +
  "flex flex-col items-center gap-2 px-4 lg:bottom-6 lg:items-end lg:px-8";

function Toast({ item, onDismiss, className }: { item: ToastItem; onDismiss: (id: number) => void; className?: string | undefined }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (sticky(item) || paused) return;
    const timer = setTimeout(() => onDismiss(item.id), TOAST_MS);
    return () => clearTimeout(timer);
  }, [item, paused, onDismiss]);
  const Icon = ICONS[item.tone];
  const on = () => setPaused(true);
  const off = () => setPaused(false);
  return (
    <div data-testid="toast" data-tone={item.tone} onMouseEnter={on} onMouseLeave={off} onFocus={on} onBlur={off}
      onKeyDown={(e) => e.key === "Escape" && onDismiss(item.id)} className={cn(TOAST_BOX, className)}>
      <Icon size={20} weight="regular" aria-hidden
        className={cn("mt-3 shrink-0", item.tone === "danger" && "text-[color-mix(in_oklab,var(--danger),var(--ink-on)_55%)]")} />
      <span className="min-w-0 flex-1 py-2.5 break-words">{item.message}</span>
      <button type="button" onClick={() => onDismiss(item.id)} aria-label="Dismiss" style={{ outlineColor: "var(--ink-on)" }}
        className="flex size-11 shrink-0 items-center justify-center rounded-pill text-ink-on/80 hover:bg-ink-on/10 hover:text-ink-on">
        <X size={18} aria-hidden />
      </button>
    </div>
  );
}

const ToastList = ({ view, onDismiss, className }: {
  view: { toasts: ToastItem[]; waiting: number }; onDismiss: (id: number) => void; className?: string | undefined;
}) => (
  <>
    {view.waiting > 0 ? (
      <p data-testid="toast-waiting"
        className={cn("w-full max-w-sm rounded-pill bg-ink px-4 py-1.5 text-xs font-semibold text-ink-on shadow-raised", className)}>
        {`${view.waiting} more ${view.waiting === 1 ? "message" : "messages"}. Dismiss one to see the next.`}
      </p>
    ) : null}
    {view.toasts.map((item) => <Toast key={item.id} item={item} onDismiss={onDismiss} className={className} />)}
  </>
);

function PageWatch({ onChange }: { onChange: () => void }) {
  const page = pageKey(usePathname(), useSearchParams().toString());
  const shown = useRef(page);
  useEffect(() => { if (shown.current !== page) { shown.current = page; onChange(); } }, [page, onChange]);
  return null;
}

/** Toasts dock at the bottom of the page, or inside the innermost open sheet via `SheetToasts`. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const ended = isEnded(useSession().session);
  const next = useRef(0);
  const phone = useSyncExternalStore(watchPhone, isPhone, () => false);
  const onPhone = useRef(phone);
  // Open sheets, innermost last; ref keeps same-tick toasts routed to the active sheet.
  const sheets = useRef<string[]>([]);
  const [sheetCount, setSheetCount] = useState(0);
  const dismiss = useCallback((id: number) => setItems((cur) => cur.filter((item) => item.id !== id)), []);
  const clear = useCallback((topic: string) => setItems((cur) => clearTopic(cur, topic)), []);
  const push = useCallback<Push>((message, tone = "success", options) => {
    const item: ToastItem = {
      id: ++next.current, tone, message, sheet: sheets.current.at(-1) ?? null,
      ...(options?.topic ? { topic: options.topic } : {}), ...(options?.keepOnNavigate ? { keepOnNavigate: true } : {}),
    };
    setItems((cur) => addToast(cur, item, onPhone.current));
  }, []);
  const openSheet = useCallback((sheet: string) => {
    sheets.current = [...sheets.current, sheet];
    setSheetCount(sheets.current.length);
    setItems(afterSheetOpened);
  }, []);
  const closeSheet = useCallback((sheet: string) => {
    sheets.current = sheets.current.filter((open) => open !== sheet);
    setSheetCount(sheets.current.length);
    setItems((cur) => afterSheetClosed(cur, sheet, sheets.current.at(-1) ?? null, onPhone.current));
  }, []);
  const routeChanged = useCallback(() => setItems(afterRouteChange), []);
  useEffect(() => {
    if (onPhone.current !== phone) { onPhone.current = phone; setItems((cur) => afterScreenChange(cur, phone)); }
  }, [phone]);
  // A message can name a customer, and an ended session leaves nothing on the screen.
  useLayoutEffect(() => { if (ended && items.length > 0) setItems([]); }, [ended, items]);
  const state = useMemo(() => ({ items, dismiss, clear, openSheet, closeSheet }), [items, dismiss, clear, openSheet, closeSheet]);
  return (
    <ToastContext.Provider value={push}>
      <ToastStateContext.Provider value={state}>
        {children}
        <Suspense fallback={null}><PageWatch onChange={routeChanged} /></Suspense>
        <div role="status" aria-live="polite" className={DOCK}>
          {sheetCount > 0 ? null : <ToastList view={shownToasts(items, null, phone)} onDismiss={dismiss} />}
        </div>
      </ToastStateContext.Provider>
    </ToastContext.Provider>
  );
}

/** Renders toasts raised while this sheet is open inside its flow. */
export function SheetToasts() {
  const state = useContext(ToastStateContext);
  const sheet = useId();
  const { openSheet, closeSheet } = state ?? {};
  // Before paint so a toast raised on open lands inside the sheet.
  useLayoutEffect(() => {
    if (!openSheet || !closeSheet) return;
    openSheet(sheet);
    return () => closeSheet(sheet);
  }, [sheet, openSheet, closeSheet]);
  return (
    <div role="status" aria-live="polite" data-slot="sheet-toasts" className="flex flex-col gap-2 px-4 sm:px-6 [&:not(:empty)]:py-3">
      <ToastList view={shownToasts(state?.items ?? [], sheet)} onDismiss={(id) => state?.dismiss(id)} className="max-w-none" />
    </div>
  );
}

export const useToast = () => {
  const push = useContext(ToastContext);
  if (!push) throw new Error("useToast must be used inside <ToastProvider>");
  return push;
};
export const useClearToasts = () => {
  const clear = useContext(ToastStateContext)?.clear;
  return useCallback((topic: string) => clear?.(topic), [clear]);
};
