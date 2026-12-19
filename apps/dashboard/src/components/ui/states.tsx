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

const ACTION = "mt-2 min-h-11 font-bold text-accent-ink underline-offset-4 hover:underline";

export function ErrorNote({ error, retry, message: override }: {
  error: unknown; retry?: (() => void) | undefined; message?: string | undefined;
}) {
  const message = override ?? (isApiError(error) ? error.message : "Something went wrong. Try again.");
  const signedOut = isApiError(error) && error.kind === "unauthorized";
  const onClick = signedOut ? () => window.location.assign(readEnvConfig().mode === "live" ? "/sign-in" : "/") : retry;
  return (
    <div role="alert" className="flex items-start gap-3 rounded-md bg-danger-tint p-4 text-sm text-fg-2">
      <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-danger" />
      <div className="flex-1">
        <p>{message}</p>
        {onClick ? <button type="button" onClick={onClick} className={ACTION}>{signedOut ? "Sign in again" : "Try again"}</button> : null}
      </div>
    </div>
  );
}

export function IncompleteNote({ list }: { list: { incomplete: boolean; loaded: number } | undefined }) {
  if (!list?.incomplete) return null;
  return (
    <p role="status" data-testid="list-incomplete" className="mb-3 flex items-start gap-2 rounded-md bg-warn-tint p-3 text-sm text-fg-2">
      <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-warn" />
      <span>List incomplete — showing first {list.loaded.toLocaleString("en-US")}.</span>
    </p>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-border-strong bg-surface px-4 py-8 text-center">
      <p className="font-bold text-fg">{title}</p>
      {children ? <p className="mt-1 text-sm text-muted">{children}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
