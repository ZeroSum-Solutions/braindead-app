"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorNote } from "@/components/ui/states";
import { useClearToasts, useToast } from "@/components/ui/toast";
import { isApiError } from "@/lib/api";
import { useApi } from "@/lib/api/react";
import { useIntentKey } from "@/lib/intent-key";
import { useKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";

export const WARN_BOX = "rounded-sm bg-warn-tint p-3 text-sm text-fg-2";

export function useSiteEnv() {
  return {
    api: useApi(), qc: useQueryClient(), keys: useKeys().keys,
    toast: useToast(), clearToasts: useClearToasts(), intents: useIntentKey(),
  };
}

export function ActionButton({ busy, disabled, busyLabel, label, icon, children, ...props }:
  Omit<ComponentProps<typeof Button>, "children"> & {
    busy: boolean; busyLabel: string; label: string; icon?: ReactNode; children?: ReactNode;
  }) {
  return (
    <Button disabled={disabled ?? busy} aria-busy={busy} {...props}>
      {icon}{busy ? busyLabel : label}{children}
    </Button>
  );
}

export function WarnNote({ className, ...props }: ComponentProps<"div">) {
  return <div role="status" className={cn(WARN_BOX, className)} {...props} />;
}

export function AccessOrError({ error, forbidden, missing, retry }: {
  error: unknown; forbidden: [string, string]; missing: [string, string]; retry: () => void;
}) {
  if (isApiError(error, "forbidden")) return <EmptyState title={forbidden[0]}>{forbidden[1]}</EmptyState>;
  if (isApiError(error, "not_found")) return <EmptyState title={missing[0]}>{missing[1]}</EmptyState>;
  return <ErrorNote error={error} retry={retry} />;
}
