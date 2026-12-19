import type { ReactNode } from "react";

export function DisabledReason({ id, children }: { id: string; children: ReactNode }) {
  return <p id={id} className="text-xs text-muted" data-testid="disabled-reason">{children}</p>;
}
