import { WarningCircle } from "@phosphor-icons/react/ssr";
import type { ReactNode } from "react";
import { isApiError, readEnvConfig } from "@/lib/api";
import { cn } from "@/lib/utils";

// The 404 server component imports page-header directly to avoid pulling in API code.
export { PageHeader } from "./page-header";

export const Skeleton = ({ className }: { className?: string }) => <div aria-hidden className={cn("skeleton h-4", className)} />;

export function LoadingRows({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div aria-busy="true" aria-label={label} className="space-y-3">
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} className="h-12" />)}
    </div>
  );
}

const NOTE_CLS = "flex items-start rounded-md text-sm text-fg-2";
const ACTION = "mt-2 min-h-11 font-bold text-accent-ink underline-offset-4 hover:underline";

export function ErrorNote({ error, retry, reload = false, message: override }: {
  error: unknown; retry?: (() => void) | undefined; message?: string | undefined;
  /** Only a new page load helps, and an app on the Home Screen has no reload button of its own. */
  reload?: boolean;
}) {
  const message = override ?? (isApiError(error) ? error.message : "Something went wrong. Try again.");
  const signedOut = isApiError(error) && error.kind === "unauthorized";
  const onClick = signedOut ? () => window.location.assign(readEnvConfig().mode === "live" ? "/sign-in" : "/")
    : reload ? () => window.location.reload() : retry;
  const action = signedOut ? "Sign in again" : reload ? "Reload the page" : "Try again";
  return (
    <div role="alert" className={cn(NOTE_CLS, "gap-3 bg-danger-tint p-4")}>
      <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-danger" />
      <div className="flex-1">
        <p>{message}</p>
        {onClick ? <button type="button" onClick={onClick} className={ACTION}>{action}</button> : null}
      </div>
    </div>
  );
}

export const IncompleteNote = ({ list }: { list: { incomplete: boolean; loaded: number } | undefined }) => list?.incomplete ? (
  <p role="status" data-testid="list-incomplete" className={cn(NOTE_CLS, "mb-3 gap-2 bg-warn-tint p-3")}>
    <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-warn" />
    <span>List incomplete — showing first {list.loaded.toLocaleString("en-US")}.</span>
  </p>
) : null;

export const EmptyState = ({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) => (
  <div className="rounded-lg border border-dashed border-border-strong bg-surface px-4 py-8 text-center">
    <p className="font-bold text-fg">{title}</p>
    {children ? <p className="mt-1 text-sm text-muted">{children}</p> : null}
    {action ? <div className="mt-4">{action}</div> : null}
  </div>
);
