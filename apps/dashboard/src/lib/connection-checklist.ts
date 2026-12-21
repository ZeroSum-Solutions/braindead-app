"use client";

import { isApiError } from "./api";
import { MANAGE_CALENDARS } from "./calendar-sync";
import { combineChecklist } from "./connection-rows";
import { MANAGE_MANAGED_CONNECTIONS } from "./managed-connections";
import { useCalendarConnections, useManagedConnections } from "./queries";
import { useCan } from "./session";

export { combineChecklist, connectionChecklist, unreadItem, type ChecklistItem, type ChecklistStatus } from "./connection-rows";

/** Shopify is owners-only; 404 hides the row (feature off), 403 surfaces as unreadable. */
export function useConnectionChecklist() {
  const canManage = useCan(MANAGE_MANAGED_CONNECTIONS);
  const canManageCalendars = useCan(MANAGE_CALENDARS);
  const calendar = useCalendarConnections();
  const managed = useManagedConnections(canManage);
  return combineChecklist(calendar, !canManage || isApiError(managed.error, "not_found") ? null : managed, { canManageCalendars });
}
